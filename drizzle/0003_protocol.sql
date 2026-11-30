CREATE TABLE IF NOT EXISTS protocol_tickets (
  round_id TEXT PRIMARY KEY REFERENCES game_rounds(id),
  player_id TEXT NOT NULL,
  wallet TEXT NOT NULL,
  wallet_verified_at INTEGER NOT NULL,
  asset TEXT NOT NULL CHECK (asset IN ('BTC', 'ETH')),
  direction TEXT NOT NULL CHECK (direction IN ('up', 'down')),
  leverage INTEGER NOT NULL CHECK (leverage > 0),
  opened_after INTEGER NOT NULL,
  open_by INTEGER NOT NULL,
  close_after INTEGER NOT NULL,
  close_by INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS protocol_receipts (
  round_id TEXT PRIMARY KEY REFERENCES protocol_tickets(round_id),
  player_id TEXT NOT NULL,
  wallet TEXT NOT NULL,
  transaction_hash TEXT NOT NULL,
  log_index TEXT NOT NULL,
  position_id TEXT NOT NULL UNIQUE,
  closed_at INTEGER NOT NULL,
  verified_at INTEGER NOT NULL,
  paper_minted_raw TEXT NOT NULL,
  adjusted_pnl_raw TEXT NOT NULL,
  user_paid_fee_raw TEXT NOT NULL,
  UNIQUE (transaction_hash, log_index),
  UNIQUE (wallet, transaction_hash)
);
--> statement-breakpoint
CREATE VIEW IF NOT EXISTS protocol_draw_entries (player_id, completed_at, receipt_id) AS
  SELECT r.player_id, r.verified_at, 'hyperevm:999:' || r.transaction_hash || ':' || r.log_index
  FROM protocol_receipts r JOIN slot_wallets w ON w.player_id = r.player_id AND w.address = r.wallet;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS protocol_native_orders (
  round_id TEXT NOT NULL REFERENCES protocol_tickets(round_id),
  action TEXT NOT NULL CHECK (action IN ('registerSessionKey', 'openPosition', 'closePositions')),
  builder TEXT NOT NULL,
  session_key TEXT NOT NULL,
  position_id TEXT,
  message TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  intent_id TEXT UNIQUE,
  submitted_at INTEGER,
  PRIMARY KEY (round_id, action)
);
