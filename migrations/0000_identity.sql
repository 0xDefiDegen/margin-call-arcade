CREATE TABLE slot_sessions (
  token_hash TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX slot_sessions_expiry ON slot_sessions(expires_at);

CREATE TABLE slot_wallets (
  player_id TEXT PRIMARY KEY,
  address TEXT NOT NULL UNIQUE,
  verified_at INTEGER NOT NULL
);

CREATE TABLE slot_wallet_challenges (
  player_id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  message TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
