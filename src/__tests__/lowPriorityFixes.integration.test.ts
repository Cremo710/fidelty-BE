import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { ulid } from "ulid";

// B5–B8: indirizzo del locale solo al titolare, locali eliminati esclusi da offerte e inviti,
// limiti sugli input, meno dati personali nelle risposte. Richiedono TEST_DATABASE_URL.
const testUrl = process.env.TEST_DATABASE_URL;

type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type Result = { statusCode: number; body: any };

/** Chiama un controller con una richiesta finta e restituisce stato e corpo della risposta. */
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

describe.skipIf(!testUrl)("integrazione correzioni B5–B8 (database di test)", () => {
  let databaseService: typeof import("../services/databaseService.js").databaseService;
  let barController: typeof import("../controllers/barController.js").barController;
  let consumptionRequestController: typeof import("../controllers/consumptionRequestController.js").consumptionRequestController;
  let authController: typeof import("../controllers/authController.js").authController;
  let barTeamService: typeof import("../services/barTeamService.js").barTeamService;
  let offerRepository: typeof import("../repositories/offerRepository.js").offerRepository;
  let barRepository: typeof import("../repositories/barRepository.js").barRepository;
  const userIds: string[] = [];
  const barIds: string[] = [];

  const db = () => databaseService.getPool();

  async function createUser() {
    const id = ulid();
    const email = `b58-${id.toLowerCase()}@example.test`;
    await db().query(
      `INSERT INTO utenti (id, name, email, password, is_email_verified, public_id, created_at)
       VALUES ($1, 'Utente test', $2, 'test-hash', TRUE, $3, NOW())`,
      [id, email, `FU-${randomBytes(4).toString("hex").slice(0, 5).toUpperCase()}`],
    );
    userIds.push(id);
    return { id, email };
  }

  /** Locale con titolare e co-manager attivi. */
  async function createBar(address = "Via Test 1, Milano") {
    const manager = await createUser();
    const coManager = await createUser();
    const barId = ulid();
    await db().query(
      `INSERT INTO bars (id, user_id, iva, merchant_name, name, address, latitude, longitude)
       VALUES ($1, $2, $3, 'Test', 'Bar dei test', $4, 45.4642, 9.19)`,
      [barId, manager.id, Array.from({ length: 11 }, () => Math.floor(Math.random() * 10)).join(""), address],
    );
    barIds.push(barId);
    await db().query(
      `INSERT INTO bar_team_members (id, bar_id, user_id, email, role, status, accepted_at)
       VALUES ($1, $2, $3, $4, 'manager', 'active', CURRENT_TIMESTAMP),
              ($5, $2, $6, $7, 'co_manager', 'active', CURRENT_TIMESTAMP)`,
      [ulid(), barId, manager.id, manager.email, ulid(), coManager.id, coManager.email],
    );
    return { barId, manager, coManager };
  }

  const updateProfile = (userId: string, barId: string, barRole: string, body: Record<string, unknown>) => call(
    (req, rep) => barController.updateProfile(req, rep),
    { userId, barRole, headers: { "content-type": "application/json", "x-bar-id": barId }, body },
  );

  const barAddress = async (barId: string) =>
    (await db().query<{ address: string }>("SELECT address FROM bars WHERE id = $1", [barId])).rows[0].address;

  beforeAll(async () => {
    if (!/test/i.test(testUrl as string)) {
      throw new Error("TEST_DATABASE_URL deve puntare a un database il cui nome/URL contiene 'test'");
    }
    process.env.DATABASE_URL = testUrl;
    // Nessuna chiamata a Google durante i test
    delete process.env.GOOGLE_GEOCODE_API_KEY;
    ({ databaseService } = await import("../services/databaseService.js"));
    ({ barController } = await import("../controllers/barController.js"));
    ({ consumptionRequestController } = await import("../controllers/consumptionRequestController.js"));
    ({ authController } = await import("../controllers/authController.js"));
    ({ barTeamService } = await import("../services/barTeamService.js"));
    ({ offerRepository } = await import("../repositories/offerRepository.js"));
    ({ barRepository } = await import("../repositories/barRepository.js"));
    await databaseService.initializeTables();
  });

  afterAll(async () => {
    if (!databaseService) return;
    for (const id of barIds) await db().query("DELETE FROM bars WHERE id = $1", [id]);
    for (const id of userIds) await db().query("DELETE FROM utenti WHERE id = $1", [id]);
    await databaseService.closePool();
  });

  describe("B5: l'indirizzo (centro del raggio GPS) lo cambia solo il titolare", () => {
    it("il co-manager riceve 403 e l'indirizzo non cambia", async () => {
      const { barId, coManager } = await createBar();
      const res = await updateProfile(coManager.id, barId, "co_manager", { address: "Via Lontana 99, Roma" });
      expect(res.statusCode).toBe(403);
      expect(res.body.code).toBe("ADDRESS_CHANGE_FORBIDDEN");
      expect(await barAddress(barId)).toBe("Via Test 1, Milano");
    });

    it("il co-manager può ancora modificare gli altri campi e reinviare lo stesso indirizzo", async () => {
      const { barId, coManager } = await createBar();
      const res = await updateProfile(coManager.id, barId, "co_manager", {
        barName: "Nuovo nome",
        address: "  Via Test 1, Milano ",
        phone: "021234567",
      });
      expect(res.statusCode).toBe(200);
      const row = await db().query<{ name: string }>("SELECT name FROM bars WHERE id = $1", [barId]);
      expect(row.rows[0].name).toBe("Nuovo nome");
    });

    it("il titolare cambia l'indirizzo", async () => {
      const { barId, manager } = await createBar();
      const res = await updateProfile(manager.id, barId, "manager", { address: "Via Nuova 2, Milano" });
      expect(res.statusCode).toBe(200);
      expect(await barAddress(barId)).toBe("Via Nuova 2, Milano");
    });
  });

  describe("B6: offerte e inviti di un locale eliminato", () => {
    it("l'offerta non si trova più e l'invito non compare né si accetta", async () => {
      const { barId, manager } = await createBar();
      const offerId = ulid();
      await db().query(
        "INSERT INTO offers (id, bar_id, title, points_required, is_active) VALUES ($1, $2, 'Caffè omaggio', 100, TRUE)",
        [offerId, barId],
      );
      const invited = await createUser();
      const invitationId = ulid();
      await db().query(
        `INSERT INTO bar_team_members (id, bar_id, email, role, status, invited_by_user_id, expires_at)
         VALUES ($1, $2, $3, 'waiter', 'pending', $4, NOW() + INTERVAL '7 days')`,
        [invitationId, barId, invited.email, manager.id],
      );

      // Prima dell'eliminazione tutto è visibile
      expect(await offerRepository.findById(offerId)).not.toBeNull();
      expect((await offerRepository.getOffersByBarId(barId)).map((o) => o.id)).toContain(offerId);
      expect((await barTeamService.listReceivedInvitations(invited.email)).map((i: any) => i.id)).toContain(invitationId);

      await db().query("UPDATE bars SET deleted_at = NOW() WHERE id = $1", [barId]);

      expect(await offerRepository.findById(offerId)).toBeNull();
      expect(await offerRepository.getOffersByBarId(barId)).toEqual([]);
      expect((await barTeamService.listReceivedInvitations(invited.email)).map((i: any) => i.id)).not.toContain(invitationId);
      const accepted = await barTeamService.acceptInvitation(invitationId, invited.id, invited.email);
      expect(accepted).toMatchObject({ status: 404, code: "INVITATION_NOT_FOUND" });
      const member = await db().query<{ status: string }>("SELECT status FROM bar_team_members WHERE id = $1", [invitationId]);
      expect(member.rows[0].status).toBe("pending");
    });
  });

  describe("B7: input senza limiti", () => {
    it("ocrSessionId che non è un id → 400 invece di arrivare a Postgres", async () => {
      const user = await createUser();
      for (const ocrSessionId of [{ $ne: null }, ["a", "b"], "x".repeat(41), "id con spazi"]) {
        const res = await call(
          (req, rep) => consumptionRequestController.create(req, rep),
          { userId: user.id, body: { ocrSessionId, userLatitude: 45.4642, userLongitude: 9.19, isMockedLocation: false } },
        );
        expect(res.statusCode).toBe(400);
        expect(res.body.code).toBe("OCR_SESSION_NOT_FOUND");
      }
    });

    it("motivo del rifiuto oltre 500 caratteri o non testuale → 400", async () => {
      const user = await createUser();
      for (const rejectionReason of ["x".repeat(501), { testo: "no" }]) {
        const res = await call(
          (req, rep) => consumptionRequestController.updateStatus(req, rep),
          { userId: user.id, params: { id: ulid() }, body: { status: "rejected", rejectionReason } },
        );
        expect(res.statusCode).toBe(400);
        expect(res.body.code).toBe("INVALID_REJECTION_REASON");
      }
    });

    it("token push oltre 512 caratteri → 400 e niente salvato", async () => {
      const user = await createUser();
      const res = await call(
        (req, rep) => authController.registerPushToken(req, rep),
        { userId: user.id, body: { token: `ExponentPushToken[${"x".repeat(600)}]`, platform: "ios" } },
      );
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe("INVALID_PUSH_TOKEN");
    });

    it("limitDays fuori intervallo non rompe l'elenco delle richieste accreditate", async () => {
      const { barId, manager } = await createBar();
      for (const limitDays of ["-5", "100000000", "abc"]) {
        const res = await call(
          (req, rep) => consumptionRequestController.listCreditedForBar(req, rep),
          { userId: manager.id, barRole: "manager", headers: { "x-bar-id": barId }, query: { limitDays } },
        );
        expect(res.statusCode).toBe(200);
      }
    });
  });

  describe("B8: meno dati personali nelle risposte", () => {
    it("le richieste in attesa mostrano al personale solo il nome del cliente", async () => {
      const { barId, manager } = await createBar();
      const customer = await createUser();
      await db().query(
        `INSERT INTO consumption_requests (
           id, requester_user_id, bar_id, amount, points_preview, status, qr_code_value, requester_name_snapshot, requester_email_snapshot
         ) VALUES ($1, $2, $3, 10, 1000, 'pending', $5, 'Mario', $4)`,
        [ulid(), customer.id, barId, customer.email, `qr-${ulid()}`],
      );
      const res = await call(
        (req, rep) => consumptionRequestController.listPendingForBar(req, rep),
        { userId: manager.id, barRole: "manager", headers: { "x-bar-id": barId } },
      );
      expect(res.statusCode).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].requester).toEqual({ name: "Mario" });
      expect(JSON.stringify(res.body)).not.toContain(customer.email);
    });

    it("l'elenco pubblico dei locali non espone l'utente titolare", async () => {
      const { barId, manager } = await createBar();
      const bars = await barRepository.getAllBars();
      const bar = bars.find((b) => b.id === barId);
      expect(bar).toBeDefined();
      expect(bar).not.toHaveProperty("user_id");
      expect(JSON.stringify(bars)).not.toContain(manager.id);
    });

    it("la dashboard del locale mostra il nome del cliente, senza email né id", async () => {
      const { barId } = await createBar();
      const customer = await createUser();
      await db().query(
        `INSERT INTO consumption_requests (
           id, requester_user_id, bar_id, amount, points_preview, status, qr_code_value, requester_name_snapshot, requester_email_snapshot
         ) VALUES ($1, $2, $3, 10, 1000, 'approved', $4, 'Mario', $5)`,
        [ulid(), customer.id, barId, `qr-${ulid()}`, customer.email],
      );
      const stats = await barRepository.getDashboardStats(barId);
      expect(stats.activities).toHaveLength(1);
      expect(stats.activities[0].userName).toBe("Utente test");
      expect(stats.activities[0]).not.toHaveProperty("userEmail");
      expect(stats.activities[0]).not.toHaveProperty("userId");
      expect(JSON.stringify(stats)).not.toContain(customer.email);
      expect(JSON.stringify(stats)).not.toContain(customer.id);
    });

    it("la classifica non espone lo userId degli altri clienti, solo il proprio", async () => {
      const { barId } = await createBar();
      const me = await createUser();
      const other = await createUser();
      await db().query(
        "INSERT INTO loyalty_cards (user_id, bar_id, points, lifetime_points) VALUES ($1, $3, 500, 500), ($2, $3, 900, 900)",
        [me.id, other.id, barId],
      );
      const ranking = await barRepository.getBarRanking(barId, me.id);
      expect(ranking.topEntries.map((e) => [e.position, e.isCurrentUser, e.userId])).toEqual([
        [1, false, null],
        [2, true, me.id],
      ]);
      expect(ranking.currentUserEntry).toMatchObject({ isCurrentUser: true, userId: me.id, position: 2 });
      expect(JSON.stringify(ranking)).not.toContain(other.id);
      // Il publicId invece si vede per tutti (codice amico pubblico)
      const otherPublicId = (await db().query<{ public_id: string }>("SELECT public_id FROM utenti WHERE id = $1", [other.id])).rows[0].public_id;
      expect(ranking.topEntries[0].publicId).toBe(otherPublicId);
    });
  });
});
