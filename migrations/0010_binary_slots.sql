CREATE TABLE cabinet_test_accounts (
  player_id TEXT PRIMARY KEY,
  balance_micros INTEGER NOT NULL DEFAULT 100000000 CHECK (balance_micros >= 0)
);
--> statement-breakpoint
CREATE TABLE cabinet_test_approvals (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES cabinet_test_accounts(player_id),
  request_id TEXT NOT NULL,
  stake_micros INTEGER NOT NULL CHECK (stake_micros BETWEEN 10000 AND 100000000),
  min_leverage INTEGER NOT NULL CHECK (min_leverage >= 1),
  max_leverage INTEGER NOT NULL CHECK (max_leverage >= 11 AND max_leverage >= min_leverage),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','spun','cancelled','expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (player_id, request_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX cabinet_test_pending ON cabinet_test_approvals(player_id) WHERE status='pending';
--> statement-breakpoint
CREATE INDEX cabinet_test_expiry ON cabinet_test_approvals(expires_at) WHERE status='pending';
--> statement-breakpoint
CREATE TRIGGER cabinet_test_reserve AFTER INSERT ON cabinet_test_approvals
BEGIN
  UPDATE cabinet_test_accounts SET balance_micros=balance_micros-NEW.stake_micros WHERE player_id=NEW.player_id;
END;
--> statement-breakpoint
CREATE TRIGGER cabinet_test_refund AFTER UPDATE OF status ON cabinet_test_approvals
WHEN OLD.status='pending' AND NEW.status IN ('cancelled','expired')
BEGIN
  UPDATE cabinet_test_accounts SET balance_micros=balance_micros+NEW.stake_micros WHERE player_id=NEW.player_id;
END;
--> statement-breakpoint
CREATE TABLE cabinet_test_positions (
  id TEXT PRIMARY KEY REFERENCES cabinet_test_approvals(id),
  player_id TEXT NOT NULL REFERENCES cabinet_test_accounts(player_id),
  stake_micros INTEGER NOT NULL CHECK (stake_micros BETWEEN 10000 AND 100000000),
  direction TEXT NOT NULL CHECK (direction IN ('up','down')),
  leverage INTEGER NOT NULL CHECK (leverage >= 1),
  take_profit_pct INTEGER NOT NULL CHECK (take_profit_pct BETWEEN 50 AND 1000),
  status TEXT NOT NULL DEFAULT 'entering' CHECK (status IN ('entering','open','won','liquidated')),
  created_at INTEGER NOT NULL,
  entry_bucket INTEGER NOT NULL,
  cursor_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0,
  entry_price_units INTEGER,
  entry_observation TEXT,
  exit_price_units INTEGER,
  exit_observation TEXT,
  closed_at INTEGER,
  payout_micros INTEGER NOT NULL DEFAULT 0 CHECK (payout_micros >= 0)
);
--> statement-breakpoint
CREATE INDEX cabinet_test_player_positions ON cabinet_test_positions(player_id,created_at DESC);
--> statement-breakpoint
CREATE INDEX cabinet_test_draw_time ON cabinet_test_positions(created_at,player_id);
--> statement-breakpoint
CREATE INDEX cabinet_test_awaiting_observation ON cabinet_test_positions(checked_at,cursor_at) WHERE status IN ('entering','open');
--> statement-breakpoint
CREATE TRIGGER cabinet_test_spin AFTER INSERT ON cabinet_test_positions
BEGIN
  UPDATE cabinet_test_approvals SET status='spun' WHERE id=NEW.id AND status='pending';
END;
--> statement-breakpoint
CREATE TRIGGER cabinet_test_payout AFTER UPDATE OF status ON cabinet_test_positions
WHEN OLD.status='open' AND NEW.status='won'
BEGIN
  UPDATE cabinet_test_accounts SET balance_micros=balance_micros+NEW.payout_micros WHERE player_id=NEW.player_id;
END;
