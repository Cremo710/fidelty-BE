import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ulid } from "ulid";

// Dopo il logout il telefono non deve più ricevere le notifiche dell'account.
const testUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testUrl)("integrazione logout e push token (database di test)", () => {
  let databaseService: typeof import("../services/databaseService.js").databaseService;
  let authController: typeof import("../controllers/authController.js").authController;
  let userRepository: typeof import("../repositories/userRepository.js").userRepository;
  let getAuthService: typeof import("../services/authService.js").getAuthService;
  const userIds: string[] = [];

  const db = () => databaseService.getPool();

  async function createUserWithSession() {
    const id = ulid();
    const email = `logout-${id.toLowerCase()}@example.test`;
    await db().query(
      `INSERT INTO utenti (id, name, email, password, is_email_verified, public_id)
       VALUES ($1, 'Logout test', $2, 'test-hash', TRUE, $3)`,
      [id, email, `FU-${id.slice(-5)}`],
    );
    userIds.push(id);
    const refreshToken = getAuthService().generateRefreshToken(id, email);
    await userRepository.saveRefreshToken(id, refreshToken, new Date(Date.now() + 86_400_000));
    return { id, refreshToken };
  }

  async function addPushToken(userId: string) {
    const token = `ExponentPushToken[${ulid()}]`;
    await db().query(
      "INSERT INTO device_push_tokens (id, user_id, token, platform) VALUES ($1, $2, $3, 'ios')",
      [ulid(), userId, token],
    );
    return token;
  }

  const pushTokenExists = async (token: string) =>
    ((await db().query("SELECT 1 FROM device_push_tokens WHERE token = $1", [token])).rowCount ?? 0) > 0;

  async function logout(body: Record<string, unknown>) {
    let statusCode = 200;
    const reply = {
      status(code: number) { statusCode = code; return reply; },
      header() { return reply; },
      send() { return reply; },
    };
    await authController.logout({ headers: {}, body } as unknown as FastifyRequest, reply as unknown as FastifyReply);
    return statusCode;
  }

  beforeAll(async () => {
    if (!/test/i.test(testUrl as string)) {
      throw new Error("TEST_DATABASE_URL deve puntare a un database il cui nome/URL contiene 'test'");
    }
    process.env.DATABASE_URL = testUrl;
    ({ databaseService } = await import("../services/databaseService.js"));
    ({ authController } = await import("../controllers/authController.js"));
    ({ userRepository } = await import("../repositories/userRepository.js"));
    ({ getAuthService } = await import("../services/authService.js"));
    await databaseService.initializeTables();
  });

  afterAll(async () => {
    if (!databaseService) return;
    for (const id of userIds) {
      await db().query("DELETE FROM device_push_tokens WHERE user_id = $1", [id]);
      await db().query("DELETE FROM utenti WHERE id = $1", [id]);
    }
    await databaseService.closePool();
  });

  it("il logout con il push token del telefono lo rimuove", async () => {
    const user = await createUserWithSession();
    const pushToken = await addPushToken(user.id);

    expect(await logout({ refreshToken: user.refreshToken, pushToken })).toBe(200);

    expect(await pushTokenExists(pushToken)).toBe(false);
  });

  it("non si può staccare il push token di un altro utente", async () => {
    const attacker = await createUserWithSession();
    const victim = await createUserWithSession();
    const victimPushToken = await addPushToken(victim.id);

    expect(await logout({ refreshToken: attacker.refreshToken, pushToken: victimPushToken })).toBe(200);

    expect(await pushTokenExists(victimPushToken)).toBe(true);
  });

  it("senza un refresh token valido non si rimuove nulla", async () => {
    const user = await createUserWithSession();
    const pushToken = await addPushToken(user.id);

    expect(await logout({ refreshToken: "non-valido", pushToken })).toBe(200);

    expect(await pushTokenExists(pushToken)).toBe(true);
  });
});
