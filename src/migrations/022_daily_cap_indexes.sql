-- 022: indici per i tetti giornalieri di punti (dailyPointsRepository).
-- Il tetto conta le richieste approved/credited assegnate "oggi": per approved_at, oppure per
-- created_at quando approved_at manca (accrediti manuali). Il predicato ora è scritto senza
-- COALESCE sulle colonne, quindi questi indici parziali coprono entrambi i casi per bar e richiedente.

CREATE INDEX IF NOT EXISTS idx_cr_bar_approved_awarded
  ON consumption_requests (bar_id, approved_at)
  WHERE status IN ('approved', 'credited') AND approved_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cr_bar_created_awarded
  ON consumption_requests (bar_id, created_at)
  WHERE status IN ('approved', 'credited') AND approved_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_cr_requester_approved_awarded
  ON consumption_requests (requester_user_id, approved_at)
  WHERE status IN ('approved', 'credited') AND approved_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cr_requester_created_awarded
  ON consumption_requests (requester_user_id, created_at)
  WHERE status IN ('approved', 'credited') AND approved_at IS NULL;
