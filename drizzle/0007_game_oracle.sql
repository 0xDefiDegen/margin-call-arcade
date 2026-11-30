ALTER TABLE game_rounds ADD COLUMN rule_version INTEGER NOT NULL DEFAULT 1 CHECK (rule_version IN (1, 2));
--> statement-breakpoint
CREATE TABLE game_oracle_quotes (
  boundary_at INTEGER PRIMARY KEY,
  quote TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE game_paper_commitments (
  player_id TEXT PRIMARY KEY,
  seed TEXT NOT NULL,
  commitment TEXT NOT NULL UNIQUE
);
