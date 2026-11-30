CREATE INDEX slot_draw_round_close ON game_rounds(close_at,player_id)
WHERE status IN ('won','lost','busted','push');
