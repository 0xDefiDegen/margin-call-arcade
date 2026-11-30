DROP TRIGGER cabinet_test_merge_wallet;
--> statement-breakpoint
DROP TRIGGER cabinet_test_retire_guest_refills;
--> statement-breakpoint
DROP TRIGGER cabinet_test_retire_guest_approvals;
--> statement-breakpoint
DROP TRIGGER cabinet_test_reserve;
--> statement-breakpoint
DROP TRIGGER cabinet_test_refund;
--> statement-breakpoint
DROP TRIGGER cabinet_test_spin;
--> statement-breakpoint
DROP TRIGGER cabinet_test_payout;
--> statement-breakpoint
CREATE TABLE cabinet_test_accounts_next (
  player_id TEXT PRIMARY KEY,
  balance_micros INTEGER NOT NULL DEFAULT 1000000000 CHECK (balance_micros >= 0)
);
--> statement-breakpoint
CREATE TABLE cabinet_test_approvals_next (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES cabinet_test_accounts_next(player_id),
  request_id TEXT NOT NULL,
  stake_micros INTEGER NOT NULL,
  legacy_stake INTEGER NOT NULL DEFAULT 0 CHECK (legacy_stake IN (0,1)),
  min_leverage INTEGER NOT NULL CHECK (min_leverage >= 1),
  max_leverage INTEGER NOT NULL CHECK (max_leverage >= 11 AND max_leverage >= min_leverage),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','spun','cancelled','expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (player_id, request_id),
  CHECK ((legacy_stake=1 AND stake_micros BETWEEN 10000 AND 100000000) OR
    (legacy_stake=0 AND stake_micros BETWEEN 10000000 AND 1000000000 AND stake_micros%1000000=0))
);
--> statement-breakpoint
CREATE TABLE cabinet_test_positions_next (
  id TEXT PRIMARY KEY REFERENCES cabinet_test_approvals_next(id),
  player_id TEXT NOT NULL REFERENCES cabinet_test_accounts_next(player_id),
  stake_micros INTEGER NOT NULL CHECK (stake_micros BETWEEN 10000 AND 1000000000),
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
  payout_micros INTEGER NOT NULL DEFAULT 0 CHECK (payout_micros >= 0),
  origin_player_id TEXT
);
--> statement-breakpoint
-- Settle the account migration before installing the reserve and payout triggers.
INSERT INTO cabinet_test_accounts_next(player_id,balance_micros)
  SELECT a.player_id,a.balance_micros+CASE WHEN m.retired=1 THEN 0 ELSE 900000000 END
  FROM cabinet_test_accounts a LEFT JOIN cabinet_test_wallet_merges m ON m.guest_id=a.player_id;
--> statement-breakpoint
INSERT INTO cabinet_test_approvals_next(id,player_id,request_id,stake_micros,legacy_stake,min_leverage,max_leverage,
    status,created_at,expires_at)
  SELECT id,player_id,request_id,stake_micros,1,min_leverage,max_leverage,status,created_at,expires_at
  FROM cabinet_test_approvals;
--> statement-breakpoint
INSERT INTO cabinet_test_positions_next(id,player_id,stake_micros,direction,leverage,take_profit_pct,status,created_at,entry_bucket,
  cursor_at,checked_at,entry_price_units,entry_observation,exit_price_units,exit_observation,closed_at,payout_micros,origin_player_id)
  SELECT id,player_id,stake_micros,direction,leverage,take_profit_pct,status,created_at,entry_bucket,
  cursor_at,checked_at,entry_price_units,entry_observation,exit_price_units,exit_observation,closed_at,payout_micros,origin_player_id FROM cabinet_test_positions;
--> statement-breakpoint
DROP TABLE cabinet_test_positions;
--> statement-breakpoint
DROP TABLE cabinet_test_approvals;
--> statement-breakpoint
DROP TABLE cabinet_test_accounts;
--> statement-breakpoint
ALTER TABLE cabinet_test_accounts_next RENAME TO cabinet_test_accounts;
--> statement-breakpoint
ALTER TABLE cabinet_test_approvals_next RENAME TO cabinet_test_approvals;
--> statement-breakpoint
ALTER TABLE cabinet_test_positions_next RENAME TO cabinet_test_positions;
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
--> statement-breakpoint
CREATE TRIGGER cabinet_test_retire_guest_approvals BEFORE INSERT ON cabinet_test_approvals
WHEN EXISTS (SELECT 1 FROM cabinet_test_wallet_merges WHERE guest_id=NEW.player_id)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER cabinet_test_retire_guest_refills BEFORE UPDATE OF balance_micros ON cabinet_test_accounts
WHEN NEW.balance_micros>OLD.balance_micros
 AND EXISTS (SELECT 1 FROM cabinet_test_wallet_merges WHERE guest_id=NEW.player_id AND retired=1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER cabinet_test_merge_wallet AFTER INSERT ON cabinet_test_wallet_merges
BEGIN
  INSERT OR IGNORE INTO cabinet_test_accounts(player_id,balance_micros) VALUES (NEW.guest_id,0);

  UPDATE cabinet_test_approvals SET status='expired'
    WHERE player_id IN (NEW.guest_id,NEW.owner_id) AND status='pending' AND expires_at<=NEW.merged_at;

  UPDATE cabinet_test_wallet_merges SET refunded_micros=COALESCE((
    SELECT stake_micros FROM cabinet_test_approvals WHERE player_id=NEW.guest_id AND status='pending'
      AND EXISTS (SELECT 1 FROM cabinet_test_approvals WHERE player_id=NEW.owner_id AND status='pending')
  ),0) WHERE guest_id=NEW.guest_id;

  -- Count one starter balance when either device is untouched. If both have
  -- committed or reserved stakes, preserve both ledgers' earned and unspent funds.
  INSERT INTO cabinet_test_accounts(player_id,balance_micros)
    SELECT NEW.owner_id, CASE WHEN EXISTS (
      SELECT 1 FROM cabinet_test_approvals WHERE player_id=NEW.guest_id AND status IN ('pending','spun')
    ) THEN balance_micros ELSE 1000000000 END
    FROM cabinet_test_accounts WHERE player_id=NEW.guest_id
    ON CONFLICT(player_id) DO UPDATE SET balance_micros=excluded.balance_micros+
      CASE WHEN cabinet_test_accounts.balance_micros=1000000000 AND NOT EXISTS (
        SELECT 1 FROM cabinet_test_approvals WHERE player_id=NEW.owner_id AND status IN ('pending','spun')
      ) THEN 0 ELSE cabinet_test_accounts.balance_micros END
    WHERE EXISTS (SELECT 1 FROM cabinet_test_approvals WHERE player_id=NEW.guest_id AND status IN ('pending','spun'));

  -- Credit the competing reservation to the merged balance without ever
  -- creating two pending approvals under one player.
  UPDATE cabinet_test_approvals SET status='cancelled'
    WHERE player_id=NEW.guest_id AND status='pending'
    AND EXISTS (SELECT 1 FROM cabinet_test_wallet_merges WHERE guest_id=NEW.guest_id AND refunded_micros>0);
  UPDATE cabinet_test_accounts SET balance_micros=balance_micros+(
    SELECT refunded_micros FROM cabinet_test_wallet_merges WHERE guest_id=NEW.guest_id
  ) WHERE player_id=NEW.owner_id;

  -- Independently issued request IDs can collide across devices. Receipt IDs
  -- remain stable and the pre-existing owner retains their original retry key.
  UPDATE cabinet_test_approvals SET request_id=':'||id
    WHERE player_id=NEW.guest_id AND request_id IN (
      SELECT request_id FROM cabinet_test_approvals WHERE player_id=NEW.owner_id
    );
  UPDATE cabinet_test_approvals SET player_id=NEW.owner_id WHERE player_id=NEW.guest_id;
  UPDATE cabinet_test_positions SET origin_player_id=COALESCE(origin_player_id,NEW.guest_id),player_id=NEW.owner_id
    WHERE player_id=NEW.guest_id;
  UPDATE cabinet_test_accounts SET balance_micros=0 WHERE player_id=NEW.guest_id;
  UPDATE cabinet_test_wallet_merges SET retired=1 WHERE guest_id=NEW.guest_id;
END;
