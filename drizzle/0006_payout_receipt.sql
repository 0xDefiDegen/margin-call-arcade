ALTER TABLE slot_draw_weeks ADD COLUMN tx_hash TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX slot_draw_weeks_payout_hash ON slot_draw_weeks(tx_hash)
  WHERE tx_hash IS NOT NULL;
