import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { ulid } from "ulid";

// B13–B16 contro un vero Postgres: refresh token (un solo successore, età massima della sessione),
// identità degli scontrini dopo la cancellazione dell'utente, email unica senza distinzione
// maiuscole/minuscole, scadenza dei riscatti limitata all'utente. Richiedono TEST_DATABASE_URL.
const testUrl = process.env.TEST_DATABASE_URL;

type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type Result = { statusCode: number; body: any };

async function call(handler: Handler, request: Record<string, unknown>): Promise<Result> {
  const result: Result = { statusCode: 200, body: undefined };
  const reply = {
    status(code: number) { result.statusCode = code; return reply; },
    header() { return reply; },
    send(payload: unknown) { result.body = payload; return reply; },
  };
  const noop = () => undefined;
  await handler(
    { headers: {}, params: {}, body: {}, log: { info: noop, warn: noop, error: noop }, ...request } as unknown as FastifyRequest,
    reply as unknown as FastifyReply,
  );
  return result;
}

describe.skipIf(!testUrl)("integrazione sessioni, identità scontrini, email e riscatti (database di test)", () => {
  let databaseService: typeof import("../services/databaseService.js").databaseService;
  let authController: typeof import("../controllers/authController.js").authController;
  let getAuthService: typeof import("../services/authService.js").getAuthService;
  let userRepository: typeof import("../repositories/userRepository.js").userRepository;
  let EmailExistsError: typeof import("../repositories/userRepository.js").EmailExistsError;
  let offerRedemptionRepository: typeof import("../repositories/offerRedemptionRepository.js").offerRedemptionRepository;
  let hashRefreshToken: typeof import("../utils/refreshTokenPolicy.js").hashRefreshToken;
  const userIds: string[] = [];
  const barIds: string[] = [];

  const db = () => databaseService.getPool();

  async function createUser(email?: string) {
    const id = ulid();
    const finalEmail = email ?? `s13-${id.toLowerCase()}@example.test`;
    await db().query(
      `INSERT INTO utenti (id, name, email, password, is_email_verified, public_id, created_at)
       VALUES ($1, 'Utente test', $2, 'test-hash', TRUE, $3, NOW())`,
      [id, finalEmail, `FU-${randomBytes(4).toString("hex").slice(0, 5).toUpperCase()}`],
    );
    userIds.push(id);
    return { id, email: finalEmail };
  }

  async function createBar(ownerId: string) {
    const barId = ulid();
    await db().query(
      `INSERT INTO bars (id, user_id, iva, merchant_name, name, address, latitude, longitude)
       VALUES ($1, $2, $3, 'Test', 'Bar dei test', 'Via Test 1', 45.4642, 9.19)`,
      [barId, ownerId, Array.from({ length: 11 }, () => Math.floor(Math.random() * 10)).join("")],
    );
    barIds.push(barId);
    return barId;
  }

  /** Login simulato: un refresh token salvato come nuova famiglia. */
  async function login(user: { id: string; email: string }) {
    const token = getAuthService().generateRefreshToken(user.id, user.email);
    await userRepository.saveRefreshToken(user.id, token, new Date(Date.now() + 7 * 24 * 3600 * 1000));
    return token;
  }

  const refresh = (refreshToken: string) =>
    call((req, rep) => authController.refreshToken(req, rep), { body: { refreshToken, rotate: true } });

  async function familyOf(token: string) {
    const row = await db().query<{ family_id: string }>("SELECT family_id FROM refresh_tokens WHERE token_hash = $1", [hashRefreshToken(token)]);
    const family = row.rows[0].family_id;
    const tokens = await db().query<{ token_hash: string; revoked: boolean }>(
      "SELECT token_hash, revoked FROM refresh_tokens WHERE family_id = $1",
      [family],
    );
    return { family, tokens: tokens.rows };
  }

  beforeAll(async () => {
    if (!/test/i.test(testUrl as string)) {
      throw new Error("TEST_DATABASE_URL deve puntare a un database il cui nome/URL contiene 'test'");
    }
    process.env.DATABASE_URL = testUrl;
    ({ databaseService } = await import("../services/databaseService.js"));
    ({ authController } = await import("../controllers/authController.js"));
    ({ getAuthService } = await import("../services/authService.js"));
    ({ userRepository, EmailExistsError } = await import("../repositories/userRepository.js"));
    ({ offerRedemptionRepository } = await import("../repositories/offerRedemptionRepository.js"));
    ({ hashRefreshToken } = await import("../utils/refreshTokenPolicy.js"));
    await databaseService.initializeTables();
  });

  afterAll(async () => {
    if (!databaseService) return;
    for (const id of barIds) await db().query("DELETE FROM bars WHERE id = $1", [id]);
    for (const id of userIds) await db().query("DELETE FROM utenti WHERE id = $1", [id]);
    await databaseService.closePool();
  });

  describe("B13: refresh token", () => {
    it("ripresentando il token appena ruotato resta un solo token attivo nella famiglia", async () => {
      const user = await createUser();
      const first = await login(user);

      const rotated = await refresh(first);
      expect(rotated.statusCode).toBe(200);
      const lostSuccessor = rotated.body.data.refreshToken as string;

      // La risposta si è persa: l'app riprova con il token vecchio, entro la tolleranza
      const retried = await refresh(first);
      expect(retried.statusCode).toBe(200);
      const successor = retried.body.data.refreshToken as string;
      expect(successor).not.toBe(lostSuccessor);

      const { tokens } = await familyOf(first);
      const active = tokens.filter((t) => !t.revoked).map((t) => t.token_hash);
      expect(active).toEqual([hashRefreshToken(successor)]);

      // Il successore emesso con la risposta persa non è più utilizzabile come token attivo
      const lostRow = tokens.find((t) => t.token_hash === hashRefreshToken(lostSuccessor));
      expect(lostRow?.revoked).toBe(true);
      expect((await refresh(successor)).statusCode).toBe(200);
    });

    it("un token ruotato 5 minuti fa è ancora accettato; ruotato 11 minuti fa è riuso e revoca la famiglia", async () => {
      const user = await createUser();
      const first = await login(user);
      expect((await refresh(first)).statusCode).toBe(200);

      await db().query("UPDATE refresh_tokens SET rotated_at = NOW() - INTERVAL '5 minutes' WHERE token_hash = $1", [hashRefreshToken(first)]);
      const withinGrace = await refresh(first);
      expect(withinGrace.statusCode).toBe(200);

      // Oltre i 10 minuti dalla rotazione lo stesso token conta come riuso
      await db().query("UPDATE refresh_tokens SET rotated_at = NOW() - INTERVAL '11 minutes' WHERE token_hash = $1", [hashRefreshToken(first)]);
      const reused = await refresh(first);
      expect(reused.statusCode).toBe(401);
      expect(reused.body.code).toBe("REFRESH_TOKEN_REUSED");
      const { tokens } = await familyOf(first);
      expect(tokens.every((t) => t.revoked)).toBe(true);
    });

    it("una sessione iniziata oltre 90 giorni fa si chiude e torna al login", async () => {
      const user = await createUser();
      const first = await login(user);
      const { family } = await familyOf(first);
      await db().query("UPDATE refresh_tokens SET created_at = NOW() - INTERVAL '91 days' WHERE family_id = $1", [family]);

      const res = await refresh(first);
      expect(res.statusCode).toBe(401);
      expect(res.body.code).toBe("REFRESH_SESSION_EXPIRED");
      const { tokens } = await familyOf(first);
      expect(tokens.every((t) => t.revoked)).toBe(true);
    });

    it("una sessione di 89 giorni si rinnova ancora", async () => {
      const user = await createUser();
      const first = await login(user);
      const { family } = await familyOf(first);
      await db().query("UPDATE refresh_tokens SET created_at = NOW() - INTERVAL '89 days' WHERE family_id = $1", [family]);

      expect((await refresh(first)).statusCode).toBe(200);
    });
  });

  describe("B14: identità degli scontrini", () => {
    it("cancellando l'account l'identità dello scontrino resta e lo blocca ancora", async () => {
      const owner = await createUser();
      const barId = await createBar(owner.id);
      const customer = await createUser();
      const sessionId = ulid();
      const docId = `${Date.now()}`.slice(-8);
      await db().query(
        `INSERT INTO receipt_ocr_sessions (id, user_id, bar_id, amount, vat_number, doc_id, receipt_date, image_sha256, consumed_at, expires_at)
         VALUES ($1, $2, $3, 12.50, '01234567890', $4, CURRENT_DATE, $5, NOW(), NOW() + INTERVAL '10 minutes')`,
        [sessionId, customer.id, barId, docId, randomBytes(32).toString("hex")],
      );
      await db().query(
        `INSERT INTO receipt_ocr_identities (session_id, vat_number, doc_id, receipt_date, amount)
         VALUES ($1, '01234567890', $2, CURRENT_DATE, 12.50)`,
        [sessionId, docId],
      );

      await db().query("DELETE FROM utenti WHERE id = $1", [customer.id]);

      const identity = await db().query<{ session_id: string | null }>(
        "SELECT session_id FROM receipt_ocr_identities WHERE vat_number = '01234567890' AND doc_id = $1",
        [docId],
      );
      expect(identity.rows).toHaveLength(1);
      expect(identity.rows[0].session_id).toBeNull();

      // Lo stesso scontrino non si può registrare di nuovo
      await expect(db().query(
        `INSERT INTO receipt_ocr_identities (session_id, vat_number, doc_id, receipt_date, amount)
         VALUES (NULL, '01234567890', $1, CURRENT_DATE, 12.50)`,
        [docId],
      )).rejects.toMatchObject({ code: "23505" });
      await db().query("DELETE FROM receipt_ocr_identities WHERE vat_number = '01234567890' AND doc_id = $1", [docId]);
    });
  });

  describe("B15: email senza distinzione maiuscole/minuscole", () => {
    it("non si registra una seconda volta la stessa email con maiuscole diverse", async () => {
      const email = `case-${ulid().toLowerCase()}@example.test`;
      await createUser(email);
      await expect(
        userRepository.createUser({ name: "Doppione", email: email.toUpperCase(), password: "x" }),
      ).rejects.toBeInstanceOf(EmailExistsError);
      const count = await db().query("SELECT 1 FROM utenti WHERE lower(email) = $1", [email]);
      expect(count.rowCount).toBe(1);
    });

    it("findByEmail trova l'utente qualunque sia il formato", async () => {
      const email = `find-${ulid().toLowerCase()}@example.test`;
      const user = await createUser(email);
      expect((await userRepository.findByEmail(email.toUpperCase()))?.id).toBe(user.id);
    });
  });

  describe("B16: scadenza dei riscatti", () => {
    it("aggiorna solo i riscatti scaduti dell'utente indicato", async () => {
      const owner = await createUser();
      const barId = await createBar(owner.id);
      const offerId = ulid();
      await db().query(
        "INSERT INTO offers (id, bar_id, title, points_required, is_active) VALUES ($1, $2, 'Caffè', 100, TRUE)",
        [offerId, barId],
      );
      const a = await createUser();
      const b = await createUser();
      const insert = async (userId: string, expiresSql: string) => {
        const id = ulid();
        await db().query(
          `INSERT INTO offer_redemptions (id, user_id, bar_id, offer_id, status, points_amount, qr_nonce, expires_at)
           VALUES ($1, $2, $3, $4, 'frozen', 100, $5, ${expiresSql})`,
          [id, userId, barId, offerId, randomBytes(16).toString("hex")],
        );
        return id;
      };
      const expiredA = await insert(a.id, "NOW() - INTERVAL '1 minute'");
      const activeA = await insert(a.id, "NOW() + INTERVAL '10 minutes'");
      const expiredB = await insert(b.id, "NOW() - INTERVAL '1 minute'");

      expect(await offerRedemptionRepository.expireStaleRedemptions({ userId: a.id, barId })).toBe(1);

      const status = async (id: string) =>
        (await db().query<{ status: string }>("SELECT status FROM offer_redemptions WHERE id = $1", [id])).rows[0].status;
      expect(await status(expiredA)).toBe("expired");
      expect(await status(activeA)).toBe("frozen");
      expect(await status(expiredB)).toBe("frozen");

      // Il riscatto scaduto di B non blocca punti anche se non ancora aggiornato
      const snapshot = await offerRedemptionRepository.getUserBarPointsSnapshot(b.id, barId);
      expect(snapshot?.frozenPoints ?? 0).toBe(0);

      expect(await offerRedemptionRepository.expireStaleRedemptions({ redemptionId: expiredB })).toBe(1);
      expect(await status(expiredB)).toBe("expired");
      const events = await db().query("SELECT 1 FROM offer_redemption_events WHERE redemption_id = ANY($1) AND event_type = 'expired'", [[expiredA, expiredB]]);
      expect(events.rowCount).toBe(2);
    });
  });
});
