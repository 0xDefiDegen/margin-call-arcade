CREATE TABLE IF NOT EXISTS slot_privy_profiles(
  address TEXT PRIMARY KEY,
  provider_type TEXT NOT NULL,
  privy_user_id TEXT,
  email TEXT,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
UPDATE slot_privy_profiles SET provider_type='session-ephemeral', privy_user_id=NULL WHERE provider_type='privy-embedded';
