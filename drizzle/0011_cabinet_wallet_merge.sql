ALTER TABLE cabinet_test_positions ADD COLUMN origin_player_id TEXT;
--> statement-breakpoint
CREATE TABLE cabinet_test_wallet_merges (
  guest_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  merged_at INTEGER NOT NULL,
  refunded_micros INTEGER NOT NULL DEFAULT 0,
  retired INTEGER NOT NULL DEFAULT 0,
  CHECK (guest_id != owner_id)
);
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
    ) THEN balance_micros ELSE 100000000 END
    FROM cabinet_test_accounts WHERE player_id=NEW.guest_id
    ON CONFLICT(player_id) DO UPDATE SET balance_micros=excluded.balance_micros+
      CASE WHEN cabinet_test_accounts.balance_micros=100000000 AND NOT EXISTS (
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
