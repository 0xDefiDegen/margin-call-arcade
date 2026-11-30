CREATE TABLE protocol_tickets_next (
  round_id TEXT PRIMARY KEY,
  request_id TEXT,
  instrument_id INTEGER NOT NULL CHECK (instrument_id BETWEEN 0 AND 4294967295),
  created_at INTEGER NOT NULL,
  minimum_margin_raw TEXT,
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
CREATE TABLE protocol_receipts_next (
  round_id TEXT PRIMARY KEY REFERENCES protocol_tickets_next(round_id),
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
CREATE TABLE protocol_native_orders_next (
  round_id TEXT NOT NULL REFERENCES protocol_tickets_next(round_id),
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
--> statement-breakpoint
INSERT INTO protocol_tickets_next (round_id, instrument_id, created_at, player_id, wallet, wallet_verified_at,
  asset, direction, leverage, opened_after, open_by, close_after, close_by)
SELECT round_id, CASE asset WHEN 'BTC' THEN 0 WHEN 'ETH' THEN 1 END, opened_after, player_id, wallet, wallet_verified_at,
  asset, direction, leverage, opened_after, open_by, close_after, close_by FROM protocol_tickets;
--> statement-breakpoint
INSERT INTO protocol_receipts_next SELECT * FROM protocol_receipts;
--> statement-breakpoint
INSERT INTO protocol_native_orders_next SELECT * FROM protocol_native_orders;
--> statement-breakpoint
DROP VIEW protocol_draw_entries;
--> statement-breakpoint
DROP TABLE protocol_native_orders;
--> statement-breakpoint
DROP TABLE protocol_receipts;
--> statement-breakpoint
DROP TABLE protocol_tickets;
--> statement-breakpoint
ALTER TABLE protocol_tickets_next RENAME TO protocol_tickets;
--> statement-breakpoint
ALTER TABLE protocol_receipts_next RENAME TO protocol_receipts;
--> statement-breakpoint
ALTER TABLE protocol_native_orders_next RENAME TO protocol_native_orders;
--> statement-breakpoint
CREATE UNIQUE INDEX protocol_ticket_request
  ON protocol_tickets(player_id, wallet, request_id) WHERE request_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX protocol_ticket_latest ON protocol_tickets(player_id, wallet, created_at DESC);
--> statement-breakpoint
CREATE VIEW protocol_draw_entries (player_id, completed_at, receipt_id) AS
  SELECT r.player_id, r.verified_at, 'hyperevm:999:' || r.transaction_hash || ':' || r.log_index
  FROM protocol_receipts r JOIN slot_wallets w ON w.player_id = r.player_id AND w.address = r.wallet;
