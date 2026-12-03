import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import pkg from "pg";

const { Pool } = pkg;

// Gli .sql non vengono copiati da tsc in dist/: si leggono sempre da src/migrations
const MIGRATIONS_DIR = fs.existsSync(path.resolve(process.cwd(), "src/migrations"))
  ? path.resolve(process.cwd(), "src/migrations")
  : path.dirname(fileURLToPath(import.meta.url));


/**
 * Attesa massima per un lock di tabella durante una migrazione. Senza limite, una migrazione che
 * aspetta un lock mette in coda dietro di sé tutte le query dell'app su quella tabella (anche quelle
 * della vecchia istanza durante il deploy). Con il limite la migrazione fallisce, riprova poco dopo,
 * e se il lock resta occupato l'avvio si ferma: Render tiene in servizio la versione precedente.
 */
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const LOCK_NOT_AVAILABLE = "55P03";

export interface RunMigrationsOptions {
  /** Cartella dei file .sql (per i test). */
  dir?: string;
  lockTimeoutMs?: number;
  retryDelayMs?: number;
  maxAttempts?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function listMigrationFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((file) => /^\d{3}_.+\.sql$/.test(file))
    .sort();
}

/**
 * Applica in ordine i file SQL di src/migrations non ancora registrati in schema_migrations.
 * Ogni file viene eseguito in una transazione insieme alla sua registrazione.
 */
export async function runMigrations(
  pool: InstanceType<typeof Pool>,
  options: RunMigrationsOptions = {},
): Promise<string[]> {
  const dir = options.dir ?? MIGRATIONS_DIR;
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const client = await pool.connect();
  const applied: string[] = [];

  try {
    // Lock globale: più istanze che partono insieme non applicano due volte le migration
    await client.query("SELECT pg_advisory_lock(hashtext('fidelty_migrations'))");
    // Impostato dopo il lock globale, che invece deve poter aspettare l'altra istanza
    await client.query(`SET lock_timeout = '${Math.round(lockTimeoutMs)}ms'`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name        VARCHAR(255) PRIMARY KEY,
        applied_at  TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    const files = listMigrationFiles(dir);
    const done = new Set<string>(
      (await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name),
    );

    // Tutte le migration sono idempotenti: su un database già in uso la prima esecuzione
    // le riapplica senza effetti e le registra.
    for (const file of files) {
      if (done.has(file)) continue;

      const sql = fs.readFileSync(path.join(dir, file), "utf8");
      console.log(`🚚 Applico migration ${file}...`);

      for (let attempt = 1; ; attempt++) {
        try {
          // I file che contengono già BEGIN/COMMIT gestiscono da soli la transazione
          const selfManaged = /^\s*BEGIN\s*;/im.test(sql);
          if (!selfManaged) await client.query("BEGIN");
          await client.query(sql);
          await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
          if (!selfManaged) await client.query("COMMIT");
          applied.push(file);
          break;
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          const lockBusy = (error as { code?: string })?.code === LOCK_NOT_AVAILABLE;
          if (lockBusy && attempt < maxAttempts) {
            console.warn(
              `⏳ Migration ${file}: tabella occupata (lock oltre ${lockTimeoutMs} ms), nuovo tentativo ${attempt + 1}/${maxAttempts} tra ${retryDelayMs} ms`,
            );
            await sleep(retryDelayMs);
            continue;
          }
          console.error(`❌ Migration ${file} fallita:`, error);
          throw error;
        }
      }
    }
  } finally {
    // Il client torna nel pool: niente lock_timeout per le query dell'app
    await client.query("RESET lock_timeout").catch(() => undefined);
    await client.query("SELECT pg_advisory_unlock(hashtext('fidelty_migrations'))").catch(() => undefined);
    client.release();
  }

  return applied;
}
