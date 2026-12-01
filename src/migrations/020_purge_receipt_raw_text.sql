-- 020: il testo completo letto dagli scontrini (raw_text) non si conserva oltre l'uso.
-- Da questa versione viene azzerato quando la sessione OCR viene consumata; qui si azzera
-- quello delle sessioni già consumate in passato. Nessun codice lo rilegge dopo la lettura:
-- l'invio della richiesta usa i campi già estratti (importo, P.IVA, numero, data).
-- Le sessioni scadute e mai usate vengono già cancellate per intero dalla pulizia periodica.

UPDATE receipt_ocr_sessions
SET raw_text = NULL
WHERE raw_text IS NOT NULL
  AND consumed_at IS NOT NULL;
