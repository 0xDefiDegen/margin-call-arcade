CREATE TABLE slot_draw_weeks (
  week_start INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','frozen','awaiting_seal','sealed','drawn','empty')),
  vault_address TEXT,
  entries INTEGER NOT NULL DEFAULT 0,
  root TEXT,
  beacon_round INTEGER,
  randomness TEXT,
  signature TEXT,
  winner_idx INTEGER,
  winner TEXT,
  winner_proof TEXT,
  prize_raw TEXT,
  paid INTEGER NOT NULL DEFAULT 0,
  frozen_at INTEGER,
  drawn_at INTEGER
);
--> statement-breakpoint
CREATE TABLE slot_draw_entries (
  week_start INTEGER NOT NULL REFERENCES slot_draw_weeks(week_start),
  idx INTEGER NOT NULL,
  address TEXT NOT NULL,
  PRIMARY KEY(week_start,idx),
  UNIQUE(week_start,address)
);
