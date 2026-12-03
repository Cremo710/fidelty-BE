import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import pkg from "pg";
import { ulid } from "ulid";
import { runMigrations } from "../migrations/runner.js";

// Una migrazione che trova la tabella bloccata non deve restare in attesa all'infinito
// (mettendo in coda tutte le query dell'app): fallisce dopo lock_timeout e riprova.
const testUrl = process.env.TEST_DATABASE_URL;
const { Pool } = pkg;

describe.skipIf(!testUrl)("integrazione runner migrazioni e lock_timeout (database di test)", () => {
  let pool: InstanceType<typeof Pool>;
  let dir: string;
  let table: string;
  let migrationFile: string;
  const blockers: pkg.PoolClient[] = [];

  /** Un'altra connessione tiene la tabella bloccata, come una query lunga dell'app. */
  async function holdTableLock() {
    const blocker = await pool.connect();
    blockers.push(blocker);
    await blocker.query("BEGIN");
    await blocker.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    return async () => {
      await blocker.query("ROLLBACK");
      blocker.release();
      blockers.splice(blockers.indexOf(blocker), 1);
    };
  }

  const isRegistered = async () =>
    ((await pool.query("SELECT 1 FROM schema_migrations WHERE name = $1", [migrationFile])).rowCount ?? 0) > 0;

  beforeAll(async () => {
    if (!/test/i.test(testUrl as string)) {
      throw new Error("TEST_DATABASE_URL deve puntare a un database il cui nome/URL contiene 'test'");
    }
    pool = new Pool({ connectionString: testUrl, max: 3 });
    const id = ulid().toLowerCase();
    table = `lock_probe_${id}`;
    migrationFile = `900_lock_probe_${id}.sql`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fidelty-migrations-"));
    fs.writeFileSync(path.join(dir, migrationFile), `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS extra INT;\n`);
    await pool.query(`CREATE TABLE ${table} (id INT)`);
  });

  afterEach(async () => {
    for (const blocker of [...blockers]) {
      await blocker.query("ROLLBACK").catch(() => undefined);
      blocker.release();
    }
    blockers.length = 0;
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query("DELETE FROM schema_migrations WHERE name = $1", [migrationFile]).catch(() => undefined);
    await pool.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("con la tabella bloccata fallisce con 55P03 invece di aspettare, e non registra la migrazione", async () => {
    await holdTableLock();
    const started = Date.now();

    await expect(
      runMigrations(pool, { dir, lockTimeoutMs: 200, retryDelayMs: 50, maxAttempts: 2 }),
    ).rejects.toMatchObject({ code: "55P03" });

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await isRegistered()).toBe(false);
  });

  it("se il lock si libera, il nuovo tentativo applica la migrazione", async () => {
    const release = await holdTableLock();
    setTimeout(() => { void release(); }, 300);

    const applied = await runMigrations(pool, { dir, lockTimeoutMs: 200, retryDelayMs: 400, maxAttempts: 3 });

    expect(applied).toEqual([migrationFile]);
    expect(await isRegistered()).toBe(true);
    const column = await pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = 'extra'",
      [table],
    );
    expect(column.rowCount).toBe(1);
  });

  it("il lock_timeout non resta sulla connessione restituita al pool", async () => {
    const single = new Pool({ connectionString: testUrl, max: 1 });
    try {
      await runMigrations(single, { dir, lockTimeoutMs: 200 });
      const setting = await single.query<{ lock_timeout: string }>("SHOW lock_timeout");
      expect(setting.rows[0].lock_timeout).toBe("0");
    } finally {
      await single.end();
    }
  });
});
