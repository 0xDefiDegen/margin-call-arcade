ALTER TABLE slot_sessions ADD COLUMN guest_roll_source TEXT;
--> statement-breakpoint
CREATE TABLE protocol_guest_rolls (
  roll_id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL,
  request_id TEXT NOT NULL,
  instrument_id INTEGER NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('up', 'down')),
  leverage INTEGER NOT NULL,
  min_leverage INTEGER NOT NULL,
  max_leverage INTEGER NOT NULL,
  directions TEXT NOT NULL,
  minimum_margin_raw TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  replaced_by TEXT,
  UNIQUE (session_hash, request_id)
);
--> statement-breakpoint
CREATE INDEX protocol_guest_rolls_active ON protocol_guest_rolls(session_hash, expires_at);
