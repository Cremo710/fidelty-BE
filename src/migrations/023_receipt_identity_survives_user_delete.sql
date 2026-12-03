-- 023: l'identità di uno scontrino già usato resta anche se l'utente cancella l'account.
-- Prima receipt_ocr_identities.session_id era la chiave primaria con ON DELETE CASCADE verso
-- receipt_ocr_sessions, che a sua volta si cancella con l'utente: lo scontrino tornava riutilizzabile
-- da un altro account. Ora la sessione cancellata lascia session_id a NULL e l'identità resta.

ALTER TABLE receipt_ocr_identities ADD COLUMN IF NOT EXISTS id BIGINT GENERATED ALWAYS AS IDENTITY;

ALTER TABLE receipt_ocr_identities DROP CONSTRAINT IF EXISTS receipt_ocr_identities_pkey;
ALTER TABLE receipt_ocr_identities ADD CONSTRAINT receipt_ocr_identities_pkey PRIMARY KEY (id);

ALTER TABLE receipt_ocr_identities ALTER COLUMN session_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_receipt_ocr_identities_session ON receipt_ocr_identities (session_id);

ALTER TABLE receipt_ocr_identities DROP CONSTRAINT IF EXISTS receipt_ocr_identities_session_id_fkey;
ALTER TABLE receipt_ocr_identities
  ADD CONSTRAINT receipt_ocr_identities_session_id_fkey
  FOREIGN KEY (session_id) REFERENCES receipt_ocr_sessions(id) ON DELETE SET NULL;
