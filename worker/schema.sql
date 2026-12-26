-- Cloudflare D1 (SQLite) schema for GIF Puzzle

CREATE TABLE IF NOT EXISTS puzzles (
  id TEXT PRIMARY KEY,
  klipy_id TEXT,
  title TEXT NOT NULL,
  media_url TEXT NOT NULL,
  preview_url TEXT NOT NULL,
  thumb_url TEXT,
  thumb_data TEXT,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  piece_count INTEGER NOT NULL DEFAULT 24,
  game_mode TEXT NOT NULL DEFAULT 'classic',
  seed INTEGER NOT NULL,
  channel_id TEXT,
  chat_message_id TEXT,
  is_published INTEGER NOT NULL DEFAULT 0,
  is_closed INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  created_by_id TEXT NOT NULL,
  created_by_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_puzzles_channel_created
  ON puzzles(channel_id, created_at DESC);

CREATE TABLE IF NOT EXISTS scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  puzzle_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  avatar_url TEXT,
  time_ms INTEGER NOT NULL,
  solved_at INTEGER NOT NULL,
  FOREIGN KEY (puzzle_id) REFERENCES puzzles(id) ON DELETE CASCADE,
  UNIQUE(puzzle_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_scores_puzzle_time
  ON scores(puzzle_id, time_ms ASC);

CREATE TABLE IF NOT EXISTS pending_launches (
  user_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  puzzle_id TEXT NOT NULL,
  gif_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, channel_id)
);

CREATE TABLE IF NOT EXISTS puzzle_starts (
  puzzle_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  PRIMARY KEY (puzzle_id, user_id)
);

CREATE TABLE IF NOT EXISTS interaction_sessions (
  user_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  interaction_token TEXT NOT NULL,
  interaction_type INTEGER NOT NULL DEFAULT 2,
  source_message_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, channel_id)
);

CREATE TABLE IF NOT EXISTS puzzle_webhooks (
  puzzle_id TEXT PRIMARY KEY,
  webhook_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

