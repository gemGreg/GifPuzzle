-- Cloudflare D1 (SQLite) schema for GifPuzzle

CREATE TABLE IF NOT EXISTS puzzles (
  id TEXT PRIMARY KEY,
  klipy_id TEXT,
  title TEXT NOT NULL,
  media_url TEXT NOT NULL,
  preview_url TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  seed INTEGER NOT NULL,
  created_by_id TEXT NOT NULL,
  created_by_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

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
