import type { D1Database } from '@cloudflare/workers-types';

/**
 * Migration runner for Cloudflare D1 database.
 * Tracks applied migrations in the _migrations table and executes new migrations.
 */

export const MIGRATION_001_INIT_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  provider_subject TEXT UNIQUE NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS profiles (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  username_normalized TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  avatar_media_id TEXT
);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dm_policy TEXT NOT NULL DEFAULT 'everyone',
  feed_preferences TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_provider_subject ON users(provider_subject);
CREATE INDEX IF NOT EXISTS idx_profiles_username_normalized ON profiles(username_normalized);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
`;

export const MIGRATION_002_SOCIAL_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS post_media (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, media_id)
);

CREATE TABLE IF NOT EXISTS post_reactions (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'like',
  created_at TEXT NOT NULL,
  PRIMARY KEY (post_id, user_id, type)
);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS follows (
  follower_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followed_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (follower_id, followed_id),
  CHECK (follower_id != followed_id)
);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_posts_feed ON posts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_author ON posts(author_id);
CREATE INDEX IF NOT EXISTS idx_posts_expires_at ON posts(expires_at);
CREATE INDEX IF NOT EXISTS idx_media_owner ON media(owner_id);
CREATE INDEX IF NOT EXISTS idx_comments_post_created ON comments(post_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_comments_author ON comments(author_id);
CREATE INDEX IF NOT EXISTS idx_follows_follower ON follows(follower_id);
CREATE INDEX IF NOT EXISTS idx_follows_followed ON follows(followed_id);
CREATE INDEX IF NOT EXISTS idx_reports_target ON reports(target_type, target_id);
`;

export const MIGRATION_003_DISCOVERY_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS classes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

INSERT OR IGNORE INTO classes (id, name) VALUES
  ('cls_2025', 'Class of 2025'),
  ('cls_2026', 'Class of 2026'),
  ('cls_2027', 'Class of 2027'),
  ('cls_2028', 'Class of 2028'),
  ('cls_alumni', 'Alumni'),
  ('cls_faculty', 'Faculty & Staff');

CREATE TABLE IF NOT EXISTS topics (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS post_topics (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  confidence REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (post_id, topic_id)
);

CREATE TABLE IF NOT EXISTS user_topic_signals (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  weight REAL NOT NULL DEFAULT 0.0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, topic_id)
);

CREATE TABLE IF NOT EXISTS impressions (
  id TEXT PRIMARY KEY,
  viewer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  shown_at TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trend_snapshots (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  window TEXT NOT NULL,
  window_start TEXT NOT NULL,
  score REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
);

CREATE INDEX IF NOT EXISTS idx_posts_body ON posts(body);
CREATE INDEX IF NOT EXISTS idx_profiles_class ON profiles(class_id);
CREATE INDEX IF NOT EXISTS idx_post_topics_topic ON post_topics(topic_id);
CREATE INDEX IF NOT EXISTS idx_user_topic_signals_user ON user_topic_signals(user_id);
CREATE INDEX IF NOT EXISTS idx_impressions_viewer_post ON impressions(viewer_id, post_id, shown_at);
CREATE INDEX IF NOT EXISTS idx_impressions_shown_at ON impressions(shown_at);
CREATE INDEX IF NOT EXISTS idx_feedback_user_post ON feedback(user_id, post_id);
CREATE INDEX IF NOT EXISTS idx_feedback_post_type ON feedback(post_id, type);
CREATE INDEX IF NOT EXISTS idx_trend_snapshots_window ON trend_snapshots(window, score DESC);
CREATE INDEX IF NOT EXISTS idx_rate_limits_key ON rate_limits(key, window_start);
`;

export const MIGRATION_004_MESSAGING_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (conversation_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_conversation_members_user ON conversation_members(user_id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, sent_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_expires ON messages(expires_at);

CREATE TABLE IF NOT EXISTS message_media (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, media_id)
);

CREATE TABLE IF NOT EXISTS blocks (
  blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);

CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks(blocked_id);

CREATE TABLE IF NOT EXISTS report_evidence (
  id TEXT PRIMARY KEY NOT NULL,
  report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  snapshot TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_report_evidence_report ON report_evidence(report_id);
CREATE INDEX IF NOT EXISTS idx_report_evidence_expires ON report_evidence(expires_at);
`;

export const MIGRATION_005_ONBOARDING_SQL = `
-- 005_onboarding.sql: campuses, private sign-up data, sign-up tickets, profile styles
PRAGMA foreign_keys = ON;

-- campuses: approved list (seeded by an admin) plus student-requested pending entries
CREATE TABLE IF NOT EXISTS campuses (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  name_normalized TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  city_normalized TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'pending')),
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_campuses_name_city ON campuses(name_normalized, city_normalized);
CREATE INDEX IF NOT EXISTS idx_campuses_city ON campuses(city_normalized);
CREATE INDEX IF NOT EXISTS idx_campuses_status ON campuses(status);

-- campus_requests: who asked for a pending campus (actor_key is a user id or 'ticket:<id>' during sign-up)
CREATE TABLE IF NOT EXISTS campus_requests (
  campus_id TEXT NOT NULL REFERENCES campuses(id) ON DELETE CASCADE,
  actor_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (campus_id, actor_key)
);

CREATE INDEX IF NOT EXISTS idx_campus_requests_actor ON campus_requests(actor_key);

-- Profile additions. real_name is shown on the profile page only.
ALTER TABLE profiles ADD COLUMN campus_id TEXT REFERENCES campuses(id) ON DELETE SET NULL;
ALTER TABLE profiles ADD COLUMN real_name TEXT;
ALTER TABLE profiles ADD COLUMN wallpaper_id TEXT;
ALTER TABLE profiles ADD COLUMN theme_id TEXT;
ALTER TABLE profiles ADD COLUMN text_style_id TEXT;

CREATE INDEX IF NOT EXISTS idx_profiles_campus ON profiles(campus_id);
CREATE INDEX IF NOT EXISTS idx_profiles_class ON profiles(class_id);

-- user_private: never returned by any API. Kept out of profiles on purpose so SELECT * cannot leak it.
CREATE TABLE IF NOT EXISTS user_private (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  roll_last3 TEXT CHECK (roll_last3 IS NULL OR (length(roll_last3) = 3 AND roll_last3 NOT GLOB '*[^0-9]*'))
);

-- signup_tickets: short-lived, single-use proof that a Google account was verified. No user row exists yet.
CREATE TABLE IF NOT EXISTS signup_tickets (
  id TEXT PRIMARY KEY NOT NULL,
  provider_subject TEXT NOT NULL,
  email TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_signup_tickets_expires ON signup_tickets(expires_at);
`;

export const MIGRATION_006_BUNDLED_CAMPUSES_SQL = `
-- 006_bundled_campuses.sql: campus names now ship inside the app (shared/campuses.ts).
-- Rebuilds profiles without the foreign key on campus_id, adds campus_other (free text), and
-- drops the campuses and campus_requests tables. D1 enforces foreign keys, so the rebuild defers them.
PRAGMA defer_foreign_keys = true;

CREATE TABLE profiles_new (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  username_normalized TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  avatar_media_id TEXT,
  class_id TEXT REFERENCES classes(id) ON DELETE SET NULL,
  campus_id TEXT,
  campus_other TEXT CHECK (campus_other IS NULL OR (length(campus_other) BETWEEN 2 AND 80 AND campus_id IS NULL)),
  real_name TEXT,
  wallpaper_id TEXT,
  theme_id TEXT,
  text_style_id TEXT
);

INSERT INTO profiles_new (user_id, username, username_normalized, display_name, bio, avatar_media_id, class_id, campus_id, real_name, wallpaper_id, theme_id, text_style_id)
SELECT user_id, username, username_normalized, display_name, bio, avatar_media_id, class_id, campus_id, real_name, wallpaper_id, theme_id, text_style_id FROM profiles;

DROP TABLE profiles;
ALTER TABLE profiles_new RENAME TO profiles;

CREATE INDEX IF NOT EXISTS idx_profiles_username_normalized ON profiles(username_normalized);
CREATE INDEX IF NOT EXISTS idx_profiles_class ON profiles(class_id);
CREATE INDEX IF NOT EXISTS idx_profiles_campus ON profiles(campus_id);

DROP TABLE IF EXISTS campus_requests;
DROP TABLE IF EXISTS campuses;
`;

export const MIGRATION_007_MEDIA_FOUNDATION_SQL = `
-- 007_media_foundation.sql: media kinds and metadata, per-owner dedupe hash, thumbnails, sticker library.
ALTER TABLE media ADD COLUMN kind TEXT NOT NULL DEFAULT 'photo' CHECK (kind IN ('photo','sticker','gif','video','background'));
ALTER TABLE media ADD COLUMN width INTEGER;
ALTER TABLE media ADD COLUMN height INTEGER;
ALTER TABLE media ADD COLUMN duration_ms INTEGER;
ALTER TABLE media ADD COLUMN sha256 TEXT;
ALTER TABLE media ADD COLUMN thumb_object_key TEXT;
ALTER TABLE media ADD COLUMN thumb_size_bytes INTEGER NOT NULL DEFAULT 0;

-- Dedupe is per owner only: a shared hash would reveal whether someone else already has a file.
CREATE INDEX IF NOT EXISTS idx_media_owner_sha ON media(owner_id, sha256);
CREATE INDEX IF NOT EXISTS idx_media_owner ON media(owner_id);

CREATE TABLE IF NOT EXISTS sticker_library (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, media_id)
);
CREATE INDEX IF NOT EXISTS idx_sticker_library_media ON sticker_library(media_id);
`;

export const MIGRATION_008_STICKER_KEYS_SQL = `
-- 008_sticker_keys.sql: sticker/GIF keys on posts and comments, and attachment rows for uploaded comment stickers.
-- A key is either app:<pack>/<number> (bundled, nothing stored in R2) or usr:<mediaId> (an uploaded sticker or GIF).
ALTER TABLE posts ADD COLUMN sticker_key TEXT;
ALTER TABLE comments ADD COLUMN sticker_key TEXT;

-- Uploaded stickers and GIFs are referenced through attachment tables so retention and read rules work the same everywhere.
CREATE TABLE IF NOT EXISTS comment_media (
  comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  PRIMARY KEY (comment_id, media_id)
);
CREATE INDEX IF NOT EXISTS idx_comment_media_media ON comment_media(media_id);
`;

export const MIGRATION_009_MESSAGE_STICKERS_SQL = `
-- 009_message_stickers.sql: sticker/GIF key on messages (needs the messaging tables from 004).
ALTER TABLE messages ADD COLUMN sticker_key TEXT;
`;

export const MIGRATION_010_WALLPAPER_POLLS_SQL = `
-- 010_wallpaper_polls.sql: profile background from the person's own image, and polls on posts.
ALTER TABLE profiles ADD COLUMN wallpaper_media_id TEXT;

CREATE TABLE IF NOT EXISTS polls (
  post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS poll_options (
  id TEXT PRIMARY KEY,
  poll_id TEXT NOT NULL REFERENCES polls(post_id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_poll_options_poll ON poll_options(poll_id, position);

-- One vote per account per poll: the primary key makes parallel votes collapse into one row.
CREATE TABLE IF NOT EXISTS poll_votes (
  poll_id TEXT NOT NULL REFERENCES polls(post_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  option_id TEXT NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
  voted_at TEXT NOT NULL,
  PRIMARY KEY (poll_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_poll_votes_option ON poll_votes(option_id);
`;

export const MIGRATION_011_SPAM_STRIKES_SQL = `
-- 011_spam_strikes.sql: one row per post attempt that looked like spam. Three in a row (no normal post between,
-- all within 3 days) lock posting for 3 days from the newest one.
CREATE TABLE IF NOT EXISTS spam_strikes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  signals TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_spam_strikes_user ON spam_strikes(user_id, created_at);
`;

export const MIGRATION_012_ADMIN_ROLES_SQL = `
-- 012_admin_roles.sql: who may moderate. 'user' is everyone, 'admin' is an appointed admin, 'master' is the owner.
-- Nothing in the app can set 'master': only the bootstrap command (scripts/bootstrap-master.mts) does, and the
-- unique index below means there can never be a second one, whatever any code or query tries.
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin', 'master'));
ALTER TABLE users ADD COLUMN appointed_by TEXT;
ALTER TABLE users ADD COLUMN appointed_at TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_one_master ON users(role) WHERE role = 'master';

-- Every admin action, newest first when read. No foreign keys on purpose: the log must survive deleted accounts.
CREATE TABLE IF NOT EXISTS admin_actions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_actions_created ON admin_actions(created_at DESC);
`;

export interface MigrationRecord {
  name: string;
  sql: string;
}

export const MIGRATION_013_STUDENT_VERIFICATION_SQL = `
-- 013_student_verification.sql: one registration per student per campus, and what was checked at sign-up.
--
-- campus_key  the campus id from the bundled list, or 'other:<normalized text>' for a typed campus.
-- roll_key    HMAC-SHA256 of the normalized full roll number (secret ROLL_KEY_SECRET), never the roll number itself.
--             Section, class and session are NOT part of the key: a student keeps the same roll number as they move up.
-- verification_status  'unverified' (no card check), 'provisional' (barcode on the card matched the roll number).
--             Provisional is NOT proof: a barcode can be copied. It is the most this app can say without a PGC registry.
ALTER TABLE user_private ADD COLUMN campus_key TEXT;
ALTER TABLE user_private ADD COLUMN roll_key TEXT;
ALTER TABLE user_private ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unverified'
  CHECK (verification_status IN ('unverified', 'provisional'));
ALTER TABLE user_private ADD COLUMN verification_method TEXT;
ALTER TABLE user_private ADD COLUMN verified_at TEXT;

-- The database, not the browser, decides: two sign-ups racing for the same roll number cannot both succeed.
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_private_registration
  ON user_private(campus_key, roll_key)
  WHERE campus_key IS NOT NULL AND roll_key IS NOT NULL;

-- A student who is told "already registered" is not banned; the attempt is kept here for an administrator to look at.
-- It holds no details of the other account. One row per (Google account, campus, roll number).
CREATE TABLE IF NOT EXISTS registration_disputes (
  id TEXT PRIMARY KEY NOT NULL,
  provider_subject TEXT NOT NULL,
  email TEXT,
  campus_key TEXT NOT NULL,
  roll_key TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  UNIQUE (provider_subject, campus_key, roll_key)
);
CREATE INDEX IF NOT EXISTS idx_registration_disputes_status ON registration_disputes(status, created_at);
`;

export const MIGRATION_014_APPEALS_SQL = `
-- 014_appeals.sql: a suspended or banned student can ask for a review.
--
-- appeal_tickets  short-lived, issued when a blocked account signs in with Google. A blocked account has no session,
--                 so this is how the app knows who is asking. It allows exactly one thing: sending or reading an appeal.
-- appeals         one open appeal per account. An admin grants or denies it; granting reinstates the account.
CREATE TABLE IF NOT EXISTS appeal_tickets (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_appeal_tickets_expires ON appeal_tickets(expires_at);

CREATE TABLE IF NOT EXISTS appeals (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'granted', 'denied')),
  account_status TEXT NOT NULL CHECK (account_status IN ('suspended', 'banned')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  decision_note TEXT NOT NULL DEFAULT ''
);
-- At most one open appeal per account; the database enforces it, not the screen.
CREATE UNIQUE INDEX IF NOT EXISTS idx_appeals_one_open ON appeals(user_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_appeals_status ON appeals(status, created_at);
`;

export const MIGRATION_016_IMPRESSION_COUNTER_SQL = `
-- 016_impression_counter.sql: the feed no longer counts the impressions table.
--
-- The ranked feed used to run "SELECT COUNT(*) FROM impressions WHERE post_id = p.id" for every candidate post,
-- and the only index on impressions starts with viewer_id, so every candidate caused a scan of the whole table.
-- On Cloudflare D1 that is "rows read", which the free plan caps at 5 million per day. A per-post counter that
-- is bumped when an impression row is written makes the feed read nothing extra.
ALTER TABLE posts ADD COLUMN impressions_count INTEGER NOT NULL DEFAULT 0;
UPDATE posts SET impressions_count = (SELECT COUNT(*) FROM impressions i WHERE i.post_id = posts.id);
`;

export const MIGRATION_017_STICKER_FAVORITES_SQL = `
-- 017_sticker_favorites.sql: favorites. A person can keep a sticker or GIF they saw in someone else's chat, post or comment.
--
-- Bundled stickers are only a key (nothing is stored in R2), so they go in sticker_favorites.
-- A sticker or GIF someone uploaded is copied into the person's own library (their own media row), and the row is
-- marked source = 'favorite' so the picker can show it under Favorites instead of Mine.
CREATE TABLE IF NOT EXISTS sticker_favorites (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sticker_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, sticker_key)
);
ALTER TABLE sticker_library ADD COLUMN source TEXT NOT NULL DEFAULT 'own' CHECK (source IN ('own', 'favorite'));
`;

export const MIGRATION_015_ACADEMIC_SQL = `
-- 015_academic.sql: academic details as separate fields, and what happens as a student moves up or graduates.
--
-- Kept in user_private (never returned to other people). Class/year stays in profiles.class_id.
-- academic_status   'current' or 'graduated'. A graduate keeps the account and everything they posted; nothing is deleted.
-- academic_confirmed_at  when the student last confirmed or updated these details; the renewal prompt reads it.
-- verification_detail    what the sign-up screen reported about the printed card text (client-reported, not proof).
ALTER TABLE user_private ADD COLUMN program TEXT;
ALTER TABLE user_private ADD COLUMN session TEXT;
ALTER TABLE user_private ADD COLUMN section TEXT;
ALTER TABLE user_private ADD COLUMN academic_status TEXT NOT NULL DEFAULT 'current' CHECK (academic_status IN ('current', 'graduated'));
ALTER TABLE user_private ADD COLUMN academic_confirmed_at TEXT;
ALTER TABLE user_private ADD COLUMN graduated_at TEXT;
ALTER TABLE user_private ADD COLUMN verification_detail TEXT CHECK (verification_detail IS NULL OR length(verification_detail) <= 300);
`;

export const MIGRATION_018_STORAGE_DELETES_SQL = `
-- 018_storage_deletes.sql: files are removed from storage with one call each, and nothing is forgotten.
--
-- Backblaze B2 deletes a file by its file id. The old adapter did not know the id, so every delete cost two calls
-- (look the id up, then delete). The Workers free plan allows 50 outbound calls per run, so removing about 25
-- files in one go failed quietly, and the database rows were deleted anyway: the files stayed in B2 for good.
-- The upload now keeps the id, deletes cost one call, and whatever cannot be removed in this run is queued here
-- and removed by the hourly job.
ALTER TABLE media ADD COLUMN file_id TEXT;
ALTER TABLE media ADD COLUMN thumb_file_id TEXT;
CREATE TABLE IF NOT EXISTS pending_storage_deletes (
  object_key TEXT PRIMARY KEY NOT NULL,
  file_id TEXT,
  queued_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_storage_deletes_queued ON pending_storage_deletes(queued_at);
`;

const MIGRATION_019_SHORTS_SQL = `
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
`;

export const MIGRATIONS: MigrationRecord[] = [
  {
    name: '001_init.sql',
    sql: MIGRATION_001_INIT_SQL,
  },
  {
    name: '002_social.sql',
    sql: MIGRATION_002_SOCIAL_SQL,
  },
  {
    name: '003_discovery.sql',
    sql: MIGRATION_003_DISCOVERY_SQL,
  },
  {
    // Profile reads and writes depend on these columns, so it is part of the base set.
    name: '005_onboarding.sql',
    sql: MIGRATION_005_ONBOARDING_SQL,
  },
  {
    // Campus names live in the app; profiles lose the campuses foreign key.
    name: '006_bundled_campuses.sql',
    sql: MIGRATION_006_BUNDLED_CAMPUSES_SQL,
  },
  {
    name: '007_media_foundation.sql',
    sql: MIGRATION_007_MEDIA_FOUNDATION_SQL,
  },
  {
    name: '008_sticker_keys.sql',
    sql: MIGRATION_008_STICKER_KEYS_SQL,
  },
  {
    name: '010_wallpaper_polls.sql',
    sql: MIGRATION_010_WALLPAPER_POLLS_SQL,
  },
  {
    name: '011_spam_strikes.sql',
    sql: MIGRATION_011_SPAM_STRIKES_SQL,
  },
  {
    name: '012_admin_roles.sql',
    sql: MIGRATION_012_ADMIN_ROLES_SQL,
  },
  {
    name: '013_student_verification.sql',
    sql: MIGRATION_013_STUDENT_VERIFICATION_SQL,
  },
  {
    name: '014_appeals.sql',
    sql: MIGRATION_014_APPEALS_SQL,
  },
  {
    name: '015_academic.sql',
    sql: MIGRATION_015_ACADEMIC_SQL,
  },
  {
    name: '016_impression_counter.sql',
    sql: MIGRATION_016_IMPRESSION_COUNTER_SQL,
  },
  {
    name: '017_sticker_favorites.sql',
    sql: MIGRATION_017_STICKER_FAVORITES_SQL,
  },
  {
    name: '018_storage_deletes.sql',
    sql: MIGRATION_018_STORAGE_DELETES_SQL,
  },
  {
    name: '019_shorts.sql',
    sql: MIGRATION_019_SHORTS_SQL,
  },
];

export const ALL_MIGRATIONS: MigrationRecord[] = [
  ...MIGRATIONS,
  {
    name: '004_messaging.sql',
    sql: MIGRATION_004_MESSAGING_SQL,
  },
  {
    // Needs the messaging tables, so it is part of the full set only
    name: '009_message_stickers.sql',
    sql: MIGRATION_009_MESSAGE_STICKERS_SQL,
  },
].sort((a, b) => a.name.localeCompare(b.name));

export async function runMigrations(
  db: D1Database,
  migrationsToRun: MigrationRecord[] = MIGRATIONS
): Promise<{ applied: string[] }> {
  // Ensure migration tracking table exists
  await db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name TEXT PRIMARY KEY NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedQuery = await db.prepare('SELECT name FROM _migrations').all<{ name: string }>();
  const appliedSet = new Set((appliedQuery.results || []).map((r) => r.name));

  const newlyApplied: string[] = [];

  for (const migration of migrationsToRun) {
    if (!appliedSet.has(migration.name)) {
      // Execute the migration SQL
      await db.exec(migration.sql);

      // Ensure class_id on profiles for backwards compatibility
      try {
        const cols = await db.prepare("PRAGMA table_info(profiles)").all<{ name: string }>();
        if (cols.results && !cols.results.some((c) => c.name === 'class_id')) {
          await db.exec('ALTER TABLE profiles ADD COLUMN class_id TEXT;');
        }
      } catch {
        // Ignored if already added
      }

      // Record migration as applied
      const now = new Date().toISOString();
      await db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').bind(migration.name, now).run();

      newlyApplied.push(migration.name);
    }
  }

  return { applied: newlyApplied };
}
