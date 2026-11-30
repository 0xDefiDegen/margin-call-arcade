CREATE TABLE IF NOT EXISTS game_commitments (
  player_id TEXT PRIMARY KEY,
  seed TEXT NOT NULL,
  commitment TEXT NOT NULL UNIQUE
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS game_candles (
  asset TEXT NOT NULL,
  entry_at INTEGER NOT NULL,
  candle TEXT NOT NULL,
  PRIMARY KEY (asset, entry_at)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS game_rounds (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  commitment TEXT NOT NULL UNIQUE,
  seed TEXT NOT NULL,
  digest TEXT NOT NULL,
  client_nonce TEXT NOT NULL,
  max_leverage INTEGER NOT NULL,
  asset TEXT NOT NULL CHECK (asset IN ('BTC', 'ETH')),
  direction TEXT NOT NULL CHECK (direction IN ('up', 'down')),
  leverage INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'won', 'lost', 'busted', 'void', 'push')),
  created_at INTEGER NOT NULL,
  entry_at INTEGER NOT NULL,
  close_at INTEGER NOT NULL,
  week_start INTEGER NOT NULL,
  settled_at INTEGER,
  pnl_units INTEGER,
  liquidation_price REAL,
  reason TEXT,
  UNIQUE (player_id, request_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS game_one_pending
  ON game_rounds (player_id) WHERE status = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS game_rounds_player_week ON game_rounds (player_id, week_start);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS game_rounds_week ON game_rounds (week_start);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS game_rounds_settlement ON game_rounds (close_at) WHERE status = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS game_rounds_eligibility ON game_rounds (settled_at, player_id)
  WHERE status IN ('won', 'lost', 'busted', 'push');
