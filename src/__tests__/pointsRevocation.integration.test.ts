import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ulid } from "ulid";

// Revoca punti da admin, riepilogo carte degli amici e tetto giornaliero, contro un vero Postgres.
const testUrl = process.env.TEST_DATABASE_URL;

type Result = { statusCode: number; body: any };

describe.skipIf(!testUrl)("integrazione revoca punti, amici e tetto giornaliero (database di test)", () => {
  let databaseService: typeof import("../services/databaseService.js").databaseService;
  let adminController: typeof import("../controllers/adminController.js").adminController;
  let loyaltyCardRepository: typeof import("../repositories/loyaltyCardRepository.js").loyaltyCardRepository;
  let getBarDailyPoints: typeof import("../repositories/dailyPointsRepository.js").getBarDailyPoints;
  let getUserDailyPoints: typeof import("../repositories/dailyPointsRepository.js").getUserDailyPoints;
  const userIds: string[] = [];
  const barIds: string[] = [];
  let adminId: string;
  let previousAdminIds: string | undefined;

  const db = () => databaseService.getPool();

  async function createUser() {
    const id = ulid();
    await db().query(
      `INSERT INTO utenti (id, name, email, password, is_email_verified, public_id)
       VALUES ($1, 'Revoca test', $2, 'test-hash', TRUE, $3)`,
      [id, `revoke-${id.toLowerCase()}@example.test`, `FU-${id.slice(-5)}`],
    );
    userIds.push(id);
    return id;
  }

  async function createBar(ownerId: string) {
    const id = ulid();
    const vat = String(Math.floor(Math.random() * 1e11)).padStart(11, "0");
    await db().query(
      `INSERT INTO bars (id, user_id, iva, merchant_name, name, address, latitude, longitude)
       VALUES ($1, $2, $3, 'Test', 'Bar revoca', 'Via Test 1', 45.46, 9.19)`,
      [id, ownerId, vat],
    );
    barIds.push(id);
    return id;
  }

  async function setCard(userId: string, barId: string, points: number) {
    await db().query(
      `INSERT INTO loyalty_cards (user_id, bar_id, points, lifetime_points) VALUES ($1, $2, $3, $3)
       ON CONFLICT (user_id, bar_id) DO UPDATE SET points = $3, lifetime_points = $3`,
      [userId, barId, points],
    );
  }

  async function card(userId: string, barId: string) {
    const row = await db().query<{ points: number; lifetime_points: number }>(
      "SELECT points, lifetime_points FROM loyalty_cards WHERE user_id = $1 AND bar_id = $2",
      [userId, barId],
    );
    return row.rows[0];
  }

  /** Scontrino già accreditato; con `split` i punti sono divisi tra i partecipanti indicati. */
  async function createCreditedRequest(
    requesterId: string,
    barId: string,
    pointsPreview: number,
    split: Array<{ userId: string; points: number }> = [],
    times: { createdAt?: string; approvedAt?: string | null; status?: string } = {},
  ) {
    const id = ulid();
    await db().query(
      `INSERT INTO consumption_requests
         (id, requester_user_id, bar_id, amount, points_preview, status, qr_code_value, created_at, approved_at)
       VALUES ($1, $2, $3, 10, $4, $5, $6, ${times.createdAt ?? "NOW()"}, ${times.approvedAt === undefined ? "NOW()" : times.approvedAt ?? "NULL"})`,
      [id, requesterId, barId, pointsPreview, times.status ?? "credited", `qr-${id}`],
    );
    for (const [order, participant] of split.entries()) {
      await db().query(
        `INSERT INTO consumption_request_participants (request_id, user_id, participant_order, points_allocated)
         VALUES ($1, $2, $3, $4)`,
        [id, participant.userId, order, participant.points],
      );
    }
    return id;
  }

  async function revoke(body: Record<string, unknown>): Promise<Result> {
    const result: Result = { statusCode: 200, body: undefined };
    const reply = {
      status(code: number) { result.statusCode = code; return reply; },
      header() { return reply; },
      send(payload: unknown) { result.body = payload; return reply; },
    };
    await adminController.revokePoints(
      { userId: adminId, headers: {}, body: { reason: "Scontrino falso", ...body } } as unknown as FastifyRequest,
      reply as unknown as FastifyReply,
    );
    return result;
  }

  beforeAll(async () => {
    if (!/test/i.test(testUrl as string)) {
      throw new Error("TEST_DATABASE_URL deve puntare a un database il cui nome/URL contiene 'test'");
    }
    process.env.DATABASE_URL = testUrl;
    ({ databaseService } = await import("../services/databaseService.js"));
    ({ adminController } = await import("../controllers/adminController.js"));
    ({ loyaltyCardRepository } = await import("../repositories/loyaltyCardRepository.js"));
    ({ getBarDailyPoints, getUserDailyPoints } = await import("../repositories/dailyPointsRepository.js"));
    await databaseService.initializeTables();

    adminId = await createUser();
    previousAdminIds = process.env.ADMIN_USER_IDS;
    process.env.ADMIN_USER_IDS = adminId;
  });

  afterAll(async () => {
    if (previousAdminIds === undefined) delete process.env.ADMIN_USER_IDS;
    else process.env.ADMIN_USER_IDS = previousAdminIds;
    if (!databaseService) return;
    for (const id of barIds) await db().query("DELETE FROM bars WHERE id = $1", [id]);
    for (const id of userIds) await db().query("DELETE FROM utenti WHERE id = $1", [id]);
    await databaseService.closePool();
  });

  describe("revoca punti", () => {
    it("scontrino diviso: si revoca la quota del partecipante, non quella del richiedente", async () => {
      const owner = await createUser();
      const friend = await createUser();
      const barId = await createBar(owner);
      await setCard(owner, barId, 334);
      await setCard(friend, barId, 333);
      const requestId = await createCreditedRequest(owner, barId, 1000, [
        { userId: owner, points: 334 },
        { userId: friend, points: 333 },
      ]);

      const res = await revoke({ userId: friend, barId, consumptionRequestId: requestId, pointsAmount: 333 });

      expect(res.statusCode).toBe(201);
      expect(res.body.data.points_amount).toBe(333);
      expect(await card(friend, barId)).toEqual({ points: 0, lifetime_points: 0 });
      expect((await card(owner, barId)).points).toBe(334);
    });

    it("non si revoca più della quota dello scontrino, nemmeno in due volte", async () => {
      const owner = await createUser();
      const friend = await createUser();
      const barId = await createBar(owner);
      await setCard(owner, barId, 1000);
      await setCard(friend, barId, 1000);
      const requestId = await createCreditedRequest(owner, barId, 600, [
        { userId: owner, points: 300 },
        { userId: friend, points: 300 },
      ]);

      // La quota del partecipante è 300, non il points_preview complessivo (600)
      expect((await revoke({ userId: friend, barId, consumptionRequestId: requestId, pointsAmount: 301 })).statusCode).toBe(409);
      expect((await revoke({ userId: friend, barId, consumptionRequestId: requestId, pointsAmount: 200 })).statusCode).toBe(201);
      const second = await revoke({ userId: friend, barId, consumptionRequestId: requestId, pointsAmount: 200 });
      expect(second.statusCode).toBe(409);
      expect(second.body.code).toBe("REVOCATION_EXCEEDS_ALLOCATION");
      expect((await card(friend, barId)).points).toBe(800);
    });

    it("lo scontrino deve aver dato punti a quell'utente in quel locale", async () => {
      const owner = await createUser();
      const stranger = await createUser();
      const barId = await createBar(owner);
      const otherBarId = await createBar(owner);
      await setCard(stranger, barId, 500);
      await setCard(owner, otherBarId, 500);
      const requestId = await createCreditedRequest(owner, barId, 100);

      const notParticipant = await revoke({ userId: stranger, barId, consumptionRequestId: requestId, pointsAmount: 50 });
      expect(notParticipant.statusCode).toBe(400);
      expect(notParticipant.body.code).toBe("REQUEST_NOT_FOR_USER_BAR");
      const wrongBar = await revoke({ userId: owner, barId: otherBarId, consumptionRequestId: requestId, pointsAmount: 50 });
      expect(wrongBar.statusCode).toBe(400);
      const pending = await createCreditedRequest(owner, barId, 100, [], { status: "pending", approvedAt: null });
      await setCard(owner, barId, 500);
      expect((await revoke({ userId: owner, barId, consumptionRequestId: pending, pointsAmount: 50 })).statusCode).toBe(400);
      expect((await card(stranger, barId)).points).toBe(500);
    });

    it("scala al massimo il saldo e registra i punti effettivamente tolti", async () => {
      const user = await createUser();
      const barId = await createBar(user);
      await setCard(user, barId, 40);

      const res = await revoke({ userId: user, barId, pointsAmount: 100 });

      expect(res.statusCode).toBe(201);
      expect(res.body.data.points_amount).toBe(40);
      expect((await card(user, barId)).points).toBe(0);
      const again = await revoke({ userId: user, barId, pointsAmount: 10 });
      expect(again.statusCode).toBe(409);
      expect(again.body.code).toBe("NOTHING_TO_REVOKE");
    });

    it("senza carta nel locale: 404 e nessuna revoca registrata", async () => {
      const user = await createUser();
      const barId = await createBar(user);

      const res = await revoke({ userId: user, barId, pointsAmount: 10 });

      expect(res.statusCode).toBe(404);
      expect(res.body.code).toBe("NO_LOYALTY_CARD");
      const rows = await db().query("SELECT 1 FROM points_revocations WHERE user_id = $1", [user]);
      expect(rows.rowCount).toBe(0);
    });

    it("importi non interi o fuori misura: 400 invece di errore 500", async () => {
      const user = await createUser();
      const barId = await createBar(user);
      await setCard(user, barId, 100);

      for (const pointsAmount of [0.4, 1.5, 0, -3, "abc", 2_000_000]) {
        const res = await revoke({ userId: user, barId, pointsAmount });
        expect(res.statusCode).toBe(400);
        expect(res.body.code).toBe("INVALID_POINTS_AMOUNT");
      }
      expect((await card(user, barId)).points).toBe(100);
    });

    it("solo un admin può revocare", async () => {
      const user = await createUser();
      const barId = await createBar(user);
      await setCard(user, barId, 100);
      const result: Result = { statusCode: 200, body: undefined };
      const reply = {
        status(code: number) { result.statusCode = code; return reply; },
        send(payload: unknown) { result.body = payload; return reply; },
      };
      await adminController.revokePoints(
        { userId: user, headers: {}, body: { userId: user, barId, pointsAmount: 10, reason: "Scontrino falso" } } as unknown as FastifyRequest,
        reply as unknown as FastifyReply,
      );
      expect(result.statusCode).toBe(403);
      expect((await card(user, barId)).points).toBe(100);
    });
  });

  describe("riepilogo carte degli amici", () => {
    it("una sola query dà gli stessi totali del calcolo per singolo utente", async () => {
      const a = await createUser();
      const b = await createUser();
      const noCards = await createUser();
      const bar1 = await createBar(a);
      const bar2 = await createBar(a);
      await setCard(a, bar1, 120);
      await setCard(a, bar2, 30);
      await setCard(b, bar1, 7);

      const summary = await loyaltyCardRepository.summarizeByUserIds([a, b, noCards]);

      for (const id of [a, b]) {
        const cards = await databaseService.getUserLoyaltyCards(id);
        expect(summary.get(id)).toEqual({
          cardsCount: cards.length,
          totalAvailablePoints: cards.reduce((sum, c) => sum + (c.availablePoints || 0), 0),
        });
      }
      expect(summary.get(a)).toEqual({ cardsCount: 2, totalAvailablePoints: 150 });
      expect(summary.has(noCards)).toBe(false);
      expect((await loyaltyCardRepository.summarizeByUserIds([])).size).toBe(0);
    });
  });

  describe("tetto giornaliero", () => {
    it("conta per giorno di assegnazione: approvate oggi e accrediti manuali di oggi, non le approvate ieri", async () => {
      const user = await createUser();
      const barId = await createBar(user);
      // approvata oggi (creata ieri): conta
      await createCreditedRequest(user, barId, 100, [], { createdAt: "NOW() - INTERVAL '1 day'" });
      // accredito manuale di oggi (approved_at NULL): conta per created_at
      await createCreditedRequest(user, barId, 20, [], { approvedAt: null });
      // approvata ieri: non conta
      await createCreditedRequest(user, barId, 1000, [], {
        createdAt: "NOW() - INTERVAL '2 days'",
        approvedAt: "NOW() - INTERVAL '1 day'",
      });
      // in attesa: non conta
      await createCreditedRequest(user, barId, 5000, [], { status: "pending", approvedAt: null });

      expect(await getBarDailyPoints(db(), barId)).toBe(120);
      expect(await getUserDailyPoints(db(), user)).toBe(120);
    });
  });
});
