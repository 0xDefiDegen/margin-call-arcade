CREATE TABLE slot_guest_draw_links (
  player_id TEXT PRIMARY KEY,
  address TEXT NOT NULL REFERENCES slot_wallets(address),
  verified_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE VIEW slot_draw_profiles (player_id,address,verified_at) AS
SELECT player_id,address,verified_at FROM slot_wallets
UNION ALL SELECT player_id,address,verified_at FROM slot_guest_draw_links;
