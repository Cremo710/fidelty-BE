-- 025: i riscatti ancora congelati si cercano per utente/locale e per scadenza.
-- Indice parziale: copre solo le righe 'frozen', poche rispetto allo storico.
CREATE INDEX IF NOT EXISTS idx_offer_redemptions_frozen_user_bar
  ON offer_redemptions (user_id, bar_id, expires_at)
  WHERE status = 'frozen';
