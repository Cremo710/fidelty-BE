import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ulid } from "ulid";

// Anti pre-hijacking: un attaccante che registra la stessa email della vittima (prima che la
// vittima confermi) non deve riuscire a far attivare la propria password.
// Controller veri (register, verifyEmail) su Postgres; solo l'invio delle email è simulato,
// così il test legge il codice che arriverebbe nella casella della vittima.
const testUrl = process.env.TEST_DATABASE_URL;

const sentCodes: Array<{ email: string; code: string }> = [];
vi.mock("../services/emailService.js", () => ({
  emailService: {
    sendEmailVerificationEmail: vi.fn(async (input: { recipientEmail: string; verificationToken: string }) => {
      sentCodes.push({ email: input.recipientEmail, code: input.verificationToken });
      return { sent: true };
    }),
    sendPlainTextEmail: vi.fn(async () => ({ sent: true })),
    sendPasswordResetEmail: vi.fn(async () => ({ sent: true })),
  },
}));

type Result = { statusCode: number; body: any };
async function call(
  handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
  body: Record<string, unknown>,
): Promise<Result> {
  const result: Result = { statusCode: 200, body: undefined };
  const reply = {
    status(code: number) { result.statusCode = code; return reply; },
    header() { return reply; },
    send(payload: unknown) { result.body = payload; return reply; },
  };
  await handler({ headers: {}, params: {}, body } as unknown as FastifyRequest, reply as unknown as FastifyReply);
  return result;
}

describe.skipIf(!testUrl)("integrazione verifica email (database di test)", () => {
  let databaseService: typeof import("../services/databaseService.js").databaseService;
  let authController: typeof import("../controllers/authController.js").authController;
  let userRepository: typeof import("../repositories/userRepository.js").userRepository;
  let getAuthService: typeof import("../services/authService.js").getAuthService;
  const emails: string[] = [];

  const VICTIM_PASSWORD = "Vittima123";
  const ATTACKER_PASSWORD = "Attacco456";

  const register = (email: string, password: string, name: string) =>
    call((req, rep) => authController.register(req, rep), { name, email, password });
  const verify = (email: string, token: string, password?: string) =>
    call((req, rep) => authController.verifyEmail(req, rep), password === undefined ? { email, token } : { email, token, password });
  const lastCodeFor = (email: string) => [...sentCodes].reverse().find((s) => s.email === email)!.code;
  const passwordIs = async (email: string, password: string) => {
    const user = await userRepository.findByEmail(email);
    return getAuthService().verifyPassword(password, user!.password);
  };
  const newEmail = () => {
    const email = `verify-${ulid().toLowerCase()}@example.test`;
    emails.push(email);
    return email;
  };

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

  beforeEach(() => {
    sentCodes.length = 0;
  });

  afterAll(async () => {
    if (!databaseService) return;
    for (const email of emails) {
      await databaseService.getPool().query("DELETE FROM utenti WHERE LOWER(email) = LOWER($1)", [email]);
    }
    await databaseService.closePool();
  });

  it("l'attaccante registra la stessa email dopo la vittima: la password dell'account non cambia", async () => {
    const email = newEmail();
    expect((await register(email, VICTIM_PASSWORD, "Vittima")).statusCode).toBe(201);
    expect((await register(email, ATTACKER_PASSWORD, "Attaccante")).statusCode).toBe(201);

    expect(await passwordIs(email, VICTIM_PASSWORD)).toBe(true);
    expect(await passwordIs(email, ATTACKER_PASSWORD)).toBe(false);
  });

  it("la vittima conferma il codice dell'attaccante con la propria password: rifiutato, account non attivato", async () => {
    const email = newEmail();
    await register(email, VICTIM_PASSWORD, "Vittima");
    await register(email, ATTACKER_PASSWORD, "Attaccante");
    const attackerCode = lastCodeFor(email); // arriva comunque nella casella della vittima

    const res = await verify(email, attackerCode, VICTIM_PASSWORD);

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe("INVALID_EMAIL_VERIFICATION_TOKEN");
    expect((await userRepository.findByEmail(email))!.is_email_verified).toBe(false);
  });

  it("la vittima conferma il proprio codice con la propria password: attiva, con la sua password", async () => {
    const email = newEmail();
    await register(email, VICTIM_PASSWORD, "Vittima");
    const victimCode = lastCodeFor(email);
    await register(email, ATTACKER_PASSWORD, "Attaccante");

    const res = await verify(email, victimCode, VICTIM_PASSWORD);

    expect(res.statusCode).toBe(200);
    const user = await userRepository.findByEmail(email);
    expect(user!.is_email_verified).toBe(true);
    expect(await passwordIs(email, VICTIM_PASSWORD)).toBe(true);
    expect(user!.name).toBe("Vittima");
  });

  it("attaccante per primo, vittima dopo: il codice della vittima attiva la password della vittima", async () => {
    const email = newEmail();
    await register(email, ATTACKER_PASSWORD, "Attaccante");
    await register(email, VICTIM_PASSWORD, "Vittima");
    const victimCode = lastCodeFor(email);

    const res = await verify(email, victimCode, VICTIM_PASSWORD);

    expect(res.statusCode).toBe(200);
    expect(await passwordIs(email, VICTIM_PASSWORD)).toBe(true);
    expect(await passwordIs(email, ATTACKER_PASSWORD)).toBe(false);
    expect((await userRepository.findByEmail(email))!.name).toBe("Vittima");
  });

  it("password sbagliata con il codice giusto: rifiutato e conta come tentativo fallito", async () => {
    const email = newEmail();
    await register(email, VICTIM_PASSWORD, "Vittima");
    const code = lastCodeFor(email);

    expect((await verify(email, code, "Sbagliata999")).statusCode).toBe(400);
    const attempts = await databaseService.getPool().query<{ attempts: number }>(
      `SELECT t.attempts FROM email_verification_tokens t JOIN utenti u ON u.id = t.user_id
       WHERE LOWER(u.email) = LOWER($1) AND t.consumed_at IS NULL`,
      [email],
    );
    expect(attempts.rows[0].attempts).toBe(1);
    // Poi con la password giusta funziona
    expect((await verify(email, code, VICTIM_PASSWORD)).statusCode).toBe(200);
  });

  it("app già installate (senza password): si attiva la password legata al codice confermato", async () => {
    const email = newEmail();
    await register(email, VICTIM_PASSWORD, "Vittima");
    const victimCode = lastCodeFor(email);
    await register(email, ATTACKER_PASSWORD, "Attaccante");

    expect((await verify(email, victimCode)).statusCode).toBe(200);
    expect(await passwordIs(email, VICTIM_PASSWORD)).toBe(true);
  });

  it("il codice della prima registrazione è legato alla password del primo registrante", async () => {
    const email = newEmail();
    await register(email, VICTIM_PASSWORD, "Vittima");
    const code = lastCodeFor(email);

    const stored = await databaseService.getPool().query<{ pending_password_hash: string | null; pending_name: string | null }>(
      `SELECT t.pending_password_hash, t.pending_name FROM email_verification_tokens t JOIN utenti u ON u.id = t.user_id
       WHERE LOWER(u.email) = LOWER($1) AND t.consumed_at IS NULL`,
      [email],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].pending_password_hash).not.toBeNull();
    expect(stored.rows[0].pending_name).toBe("Vittima");

    // Con una password diversa da quella della registrazione il codice è rifiutato...
    const wrong = await verify(email, code, ATTACKER_PASSWORD);
    expect(wrong.statusCode).toBe(400);
    expect(wrong.body.code).toBe("INVALID_EMAIL_VERIFICATION_TOKEN");
    expect((await userRepository.findByEmail(email))!.is_email_verified).toBe(false);
    // ...e con quella giusta l'account si attiva
    expect((await verify(email, code, VICTIM_PASSWORD)).statusCode).toBe(200);
    expect(await passwordIs(email, VICTIM_PASSWORD)).toBe(true);
  });

  it("richieste di verifica parallele con codici sbagliati: dopo 5 tentativi anche il codice giusto è rifiutato", async () => {
    const email = newEmail();
    await register(email, VICTIM_PASSWORD, "Vittima");
    const code = lastCodeFor(email);
    const wrongCode = code === "000000" ? "111111" : "000000";

    const results = await Promise.all(Array.from({ length: 20 }, () => verify(email, wrongCode, VICTIM_PASSWORD)));
    expect(results.every((r) => r.statusCode === 400)).toBe(true);

    const attempts = await databaseService.getPool().query<{ attempts: number }>(
      `SELECT t.attempts FROM email_verification_tokens t JOIN utenti u ON u.id = t.user_id
       WHERE LOWER(u.email) = LOWER($1) AND t.consumed_at IS NULL`,
      [email],
    );
    expect(attempts.rows[0].attempts).toBe(5);

    const right = await verify(email, code, VICTIM_PASSWORD);
    expect(right.statusCode).toBe(400);
    expect((await userRepository.findByEmail(email))!.is_email_verified).toBe(false);
  });
});
