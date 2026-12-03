-- 024: un'email non può essere registrata due volte con maiuscole/minuscole diverse.
-- Il codice salva già le email in minuscolo; il vincolo protegge dai dati storici e da nuovi percorsi.
-- Se esistono già duplicati la migrazione non fallisce (l'avvio non si deve bloccare): li segnala
-- nei log e non crea l'indice; vanno sistemati a mano e poi l'indice creato con una nuova migrazione.

DO $$
DECLARE
  duplicates INT;
BEGIN
  SELECT COUNT(*) INTO duplicates
  FROM (SELECT lower(email) FROM utenti GROUP BY lower(email) HAVING COUNT(*) > 1) d;

  IF duplicates > 0 THEN
    RAISE WARNING '024: % email registrate più volte con maiuscole diverse, indice unico NON creato', duplicates;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS uidx_utenti_email_lower ON utenti (lower(email));
    -- L'indice unico serve anche alle ricerche: quello semplice della 019 diventa superfluo
    DROP INDEX IF EXISTS idx_utenti_email_lower;
  END IF;
END $$;
