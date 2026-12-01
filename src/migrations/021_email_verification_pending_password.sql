-- 021: anti pre-hijacking. Ogni codice di verifica email porta con sé la password (e il nome)
-- della registrazione che l'ha generato. Ri-registrare un'email non ancora verificata non
-- sostituisce più la password dell'account: la nuova password resta "in attesa" sul nuovo codice
-- e diventa attiva solo quando quel codice viene confermato (con la password, dalle nuove app).
-- NULL = codice senza password in attesa: alla conferma resta attiva quella dell'account.

ALTER TABLE email_verification_tokens
  ADD COLUMN IF NOT EXISTS pending_password_hash TEXT,
  ADD COLUMN IF NOT EXISTS pending_name TEXT;
