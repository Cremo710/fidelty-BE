import { ulid } from "ulid";
import { databaseService } from "../services/databaseService.js";
import { loyaltyCardRepository } from "./loyaltyCardRepository.js";
import type { SignalFlag } from "../services/semaphoreService.js";
import { platformConfigRepository } from "./platformConfigRepository.js";
import { splitPointsEqually } from "../utils/pointsAllocation.js";
import { DailyPointsCapError, findDailyCapViolation } from "./dailyPointsRepository.js";
import { BAR_LIST_LIMIT, USER_HISTORY_LIMIT } from "../utils/listLimits.js";
import { findBarStaffUserIds } from "../utils/barStaff.js";

const MAX_CORRECTED_AMOUNT_RATIO = 2;

export interface ConsumptionRequestDTO {
  id: string;
  requester_user_id: string;
  bar_id: string;
  amount: string;
  points_preview: number;
  status: string;
  qr_code_value: string;
  requester_name_snapshot: string | null;
  requester_email_snapshot: string | null;
  approved_at: Date | null;
  rejected_at: Date | null;
  processed_by_user_id: string | null;
  rejection_reason: string | null;
  // Soluzione B fields
  receipt_code_block1: string | null;
  receipt_code_block2: string | null;
  receipt_submitted_at: Date | null;
  semaphore_status: "green" | "yellow" | "red" | null;
  signal_flags: SignalFlag[];
  retroactive_flagged: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface ConsumptionRequestWithBarDTO extends ConsumptionRequestDTO {
  bar_name: string | null;
  bar_business_name: string | null;
  bar_address: string | null;
  bar_logo: string | null;
  bar_piva: string | null;
}

export class ConsumptionRequestRepository {
  async createRequest(input: {
    requesterUserId: string;
    barId: string;
    amount: number;
    pointsPreview: number;
    qrCodeValue: string;
    requesterNameSnapshot?: string | null;
    requesterEmailSnapshot?: string | null;
    receiptCodeBlock1?: string | null;
    receiptCodeBlock2?: string | null;
    semaphoreStatus?: "green" | "yellow" | null;
    signalFlags?: SignalFlag[];
    initialStatus?: "pending" | "credited";
  }): Promise<ConsumptionRequestDTO> {
    const status = input.initialStatus ?? "pending";
    const query = `
      INSERT INTO consumption_requests (
        id,
        requester_user_id,
        bar_id,
        amount,
        points_preview,
        status,
        qr_code_value,
        requester_name_snapshot,
        requester_email_snapshot,
        receipt_code_block1,
        receipt_code_block2,
        receipt_submitted_at,
        semaphore_status,
        signal_flags,
        updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
              CASE WHEN $10 IS NOT NULL THEN CURRENT_TIMESTAMP ELSE NULL END,
              $12, $13, CURRENT_TIMESTAMP)
      RETURNING *
    `;

    const values = [
      ulid(),
      input.requesterUserId,
      input.barId,
      input.amount.toFixed(2),
      input.pointsPreview,
      status,
      input.qrCodeValue,
      input.requesterNameSnapshot || null,
      input.requesterEmailSnapshot || null,
      input.receiptCodeBlock1 || null,
      input.receiptCodeBlock2 || null,
      input.semaphoreStatus || null,
      JSON.stringify(input.signalFlags ?? []),
    ];

    const result = await databaseService.getPool().query(query, values);
    return result.rows[0];
  }

  /**
   * Credits a green request immediately within an existing transaction:
   * sets status='credited', adds points to loyalty card.
   */
  async creditInTransaction(
    client: import("pg").PoolClient,
    requestId: string,
    userId: string,
    barId: string,
    pointsToCredit: number,
  ): Promise<ConsumptionRequestDTO> {
    const updatedResult = await client.query<ConsumptionRequestDTO>(
      `UPDATE consumption_requests
       SET status = 'credited',
           approved_at = CURRENT_TIMESTAMP,
           updated_at  = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING *`,
      [requestId],
    );

    const participants = await client.query<{ user_id: string }>(
      `SELECT user_id
       FROM consumption_request_participants
       WHERE request_id = $1
       ORDER BY participant_order
       FOR UPDATE`,
      [requestId],
    );
    const participantIds = participants.rows.length > 0
      ? participants.rows.map((participant) => participant.user_id)
      : [userId];
    const allocations = splitPointsEqually(pointsToCredit, participantIds);

    for (const [participantOrder, allocation] of allocations.entries()) {
      await client.query(
        `INSERT INTO consumption_request_participants (request_id, user_id, participant_order, points_allocated)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (request_id, user_id)
         DO UPDATE SET points_allocated = EXCLUDED.points_allocated`,
        [requestId, allocation.userId, participantOrder, allocation.pointsAllocated],
      );
      await loyaltyCardRepository.upsertCardInTransaction(
        client,
        allocation.userId,
        barId,
        allocation.pointsAllocated,
      );
    }

    return updatedResult.rows[0];
  }

  /**
   * Marks a previously-credited request as yellow (retroactive duplicate flag).
   * Feature-flagged behind FEATURE_RETROACTIVE_DUPLICATES env var (lasciare disattivato).
   * I punti già accreditati vengono sottratti nella stessa transazione: se il barista
   * approva poi la richiesta, l'approvazione li riaccredita una sola volta.
   */
  async markAsRetroactivelyFlagged(
    client: import("pg").PoolClient,
    requestId: string,
    duplicateSignal: SignalFlag,
  ): Promise<void> {
    const updated = await client.query<{ requester_user_id: string; bar_id: string; points_preview: number }>(
      `UPDATE consumption_requests
       SET status               = 'pending',
           semaphore_status     = 'yellow',
           retroactive_flagged  = TRUE,
           signal_flags         = signal_flags || $2::jsonb,
           approved_at          = NULL,
           updated_at           = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'credited'
       RETURNING requester_user_id, bar_id, points_preview`,
      [requestId, JSON.stringify([duplicateSignal])],
    );

    const row = updated.rows[0];
    if (!row) return;

    const participants = await client.query<{ user_id: string; points_allocated: number }>(
      `SELECT user_id, points_allocated
       FROM consumption_request_participants
       WHERE request_id = $1`,
      [requestId],
    );
    const allocations = participants.rows.length > 0
      ? participants.rows
      : [{ user_id: row.requester_user_id, points_allocated: Number(row.points_preview) || 0 }];

    for (const allocation of allocations) {
      await client.query(
        `UPDATE loyalty_cards
         SET points          = GREATEST(points - $3, 0),
             lifetime_points = GREATEST(lifetime_points - $3, 0),
             updated_at      = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND bar_id = $2`,
        [allocation.user_id, row.bar_id, Number(allocation.points_allocated) || 0],
      );
    }
  }

  async listPendingByBarId(barId: string): Promise<ConsumptionRequestDTO[]> {
    // Oltre il tetto si tengono le richieste PIÙ VECCHIE (sono quelle che aspettano da più tempo),
    // poi si restituiscono dalla più recente come prima
    const query = `
      SELECT *
      FROM (
        SELECT *
        FROM consumption_requests
        WHERE bar_id = $1 AND status = 'pending'
        ORDER BY created_at ASC
        LIMIT $2
      ) oldest_pending
      ORDER BY created_at DESC
    `;

    const result = await databaseService.getPool().query(query, [barId, BAR_LIST_LIMIT]);
    return result.rows;
  }

  /** Returns auto-credited (green) requests for the bar's daily log. */
  async listCreditedByBarId(barId: string, limitDays = 7): Promise<ConsumptionRequestDTO[]> {
    const query = `
      SELECT *
      FROM consumption_requests
      WHERE bar_id = $1
        AND status = 'credited'
        AND created_at >= CURRENT_TIMESTAMP - ($2 || ' days')::interval
      ORDER BY created_at DESC
      LIMIT $3
    `;

    const result = await databaseService.getPool().query(query, [barId, limitDays, BAR_LIST_LIMIT]);
    return result.rows;
  }

  /** Storico del cliente; con barId solo quello di un locale (il tetto vale allora per quel locale). */
  async listByRequesterUserId(userId: string, barId: string | null = null): Promise<ConsumptionRequestWithBarDTO[]> {
    const query = `
      SELECT
        cr.*,
        COALESCE(participant.points_allocated, cr.points_preview) AS points_preview,
        b.name AS bar_name,
        b.merchant_name AS bar_business_name,
        b.address AS bar_address,
        b.logo AS bar_logo,
        b.iva AS bar_piva
      FROM consumption_requests cr
      LEFT JOIN bars b ON b.id = cr.bar_id
      LEFT JOIN consumption_request_participants participant
        ON participant.request_id = cr.id AND participant.user_id = $1
      WHERE (cr.requester_user_id = $1 OR participant.user_id = $1)
        AND ($3::varchar IS NULL OR cr.bar_id = $3)
      ORDER BY cr.created_at DESC
      LIMIT $2
    `;

    const result = await databaseService.getPool().query(query, [userId, USER_HISTORY_LIMIT, barId]);
    return result.rows;
  }

  async approvePendingRequest(input: {
    requestId: string;
    barId: string;
    processedByUserId: string;
    barName: string;
    barAddress: string | null;
    barPiva: string;
    correctedAmount?: number | null;
    /** true solo per chi può creare punti (points.credit_manual): gli altri correggono solo al ribasso */
    allowAmountIncrease?: boolean;
  }): Promise<ConsumptionRequestDTO> {
    // Letta prima di prendere il client: dentro la transazione non si usa il pool
    const platformConfig = await platformConfigRepository.get();
    const client = await databaseService.getPool().connect();

    try {
      await client.query("BEGIN");
      // Stesso lock per locale di creazione richiesta e accredito manuale, preso PRIMA del
      // lock di riga (stesso ordine degli altri percorsi, niente deadlock): le approvazioni
      // concorrenti vedono i totali del giorno aggiornati e non superano il tetto insieme.
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`consumption-bar:${input.barId}`]);

      const existingResult = await client.query<ConsumptionRequestDTO>(
        `
          SELECT *
          FROM consumption_requests
          WHERE id = $1 AND bar_id = $2
          FOR UPDATE
        `,
        [input.requestId, input.barId],
      );

      const existing = existingResult.rows[0];
      if (!existing) {
        throw new Error("CONSUMPTION_REQUEST_NOT_FOUND");
      }

      if (!["pending"].includes(existing.status)) {
        throw new Error("CONSUMPTION_REQUEST_ALREADY_PROCESSED");
      }

      // Importo corretto dal barista: al massimo il doppio dell'importo originale
      const originalAmount = Number(existing.amount);
      const finalAmount = (input.correctedAmount != null && input.correctedAmount > 0)
        ? input.correctedAmount
        : originalAmount;
      // Correggere al rialzo crea punti: solo titolare e co-titolare (come l'accredito manuale).
      // Il cameriere può solo confermare l'importo o ridurlo. Tolleranza di mezzo centesimo.
      if (!input.allowAmountIncrease && finalAmount > originalAmount + 0.005) {
        throw new Error("AMOUNT_INCREASE_NOT_ALLOWED");
      }
      if (finalAmount > originalAmount * MAX_CORRECTED_AMOUNT_RATIO) {
        throw new Error("CORRECTED_AMOUNT_TOO_HIGH");
      }
      const pointsEarned = Math.round(finalAmount * platformConfig.pointsPerEuro);
      // Un importo così basso da non valere nemmeno un punto non si approva: la richiesta
      // risulterebbe "approvata" senza accredito
      if (pointsEarned <= 0) {
        throw new Error("CORRECTED_AMOUNT_TOO_LOW");
      }
      const participantResult = await client.query<{ user_id: string }>(
        `SELECT user_id
         FROM consumption_request_participants
         WHERE request_id = $1
         ORDER BY participant_order
         FOR UPDATE`,
        [input.requestId],
      );
      const participantIds = participantResult.rows.length > 0
        ? participantResult.rows.map((participant) => participant.user_id)
        : [existing.requester_user_id];
      // Chi approva non può essere il richiedente né uno dei partecipanti che ricevono punti
      if (existing.requester_user_id === input.processedByUserId || participantIds.includes(input.processedByUserId)) {
        throw new Error("SELF_APPROVAL_NOT_ALLOWED");
      }
      // Chi riceve i punti può essere entrato nello staff del locale dopo l'invio della richiesta:
      // lo staff non guadagna punti nel proprio locale, quindi la richiesta non si approva
      if ((await findBarStaffUserIds(client, input.barId, participantIds)).length > 0) {
        throw new Error("RECEIPT_PARTICIPANT_IS_BAR_STAFF");
      }
      const allocations = splitPointsEqually(pointsEarned, participantIds);

      // Tetti giornalieri ricontrollati al momento dell'assegnazione: al momento della creazione
      // la richiesta era solo "gialla" e nel frattempo il cliente o il locale possono aver
      // ricevuto altri punti (o il barista può aver corretto l'importo al rialzo).
      const capViolation = await findDailyCapViolation(client, {
        barId: existing.bar_id,
        allocations: allocations.map((a) => ({ userId: a.userId, points: a.pointsAllocated })),
        maxPointsPerUserPerDay: platformConfig.maxPointsPerUserPerDay,
        maxPointsPerBarPerDay: platformConfig.maxPointsPerBarPerDay,
      });
      if (capViolation) {
        throw new DailyPointsCapError(capViolation);
      }

      for (const [participantOrder, allocation] of allocations.entries()) {
        await client.query(
          `INSERT INTO consumption_request_participants (request_id, user_id, participant_order, points_allocated)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (request_id, user_id)
           DO UPDATE SET points_allocated = EXCLUDED.points_allocated`,
          [input.requestId, allocation.userId, participantOrder, allocation.pointsAllocated],
        );
        await loyaltyCardRepository.upsertCardInTransaction(
          client,
          allocation.userId,
          existing.bar_id,
          allocation.pointsAllocated,
        );
      }

      const amountCorrected = Math.abs(finalAmount - originalAmount) > 0.004;
      const correctionFlag: SignalFlag[] = amountCorrected
        ? [{
            code: "AMOUNT_CORRECTED",
            severity: "review",
            reason: `Importo corretto dal barista da ${originalAmount.toFixed(2)} € a ${finalAmount.toFixed(2)} €.`,
          }]
        : [];

      const updatedResult = await client.query<ConsumptionRequestDTO>(
        `
          UPDATE consumption_requests
          SET
            status = 'approved',
            amount = $3,
            points_preview = $4,
            signal_flags = signal_flags || $5::jsonb,
            approved_at = CURRENT_TIMESTAMP,
            rejected_at = NULL,
            processed_by_user_id = $2,
            rejection_reason = NULL,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
          RETURNING *
        `,
        [input.requestId, input.processedByUserId, finalAmount.toFixed(2), pointsEarned, JSON.stringify(correctionFlag)],
      );

      await client.query("COMMIT");
      return updatedResult.rows[0];
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async rejectPendingRequest(input: {
    requestId: string;
    barId: string;
    processedByUserId: string;
    rejectionReason?: string | null;
  }): Promise<ConsumptionRequestDTO> {
    const client = await databaseService.getPool().connect();

    try {
      await client.query("BEGIN");

      const existingResult = await client.query<ConsumptionRequestDTO>(
        `
          SELECT *
          FROM consumption_requests
          WHERE id = $1 AND bar_id = $2
          FOR UPDATE
        `,
        [input.requestId, input.barId],
      );

      const existing = existingResult.rows[0];
      if (!existing) {
        throw new Error("CONSUMPTION_REQUEST_NOT_FOUND");
      }

      if (existing.status !== "pending") {
        throw new Error("CONSUMPTION_REQUEST_ALREADY_PROCESSED");
      }

      const updatedResult = await client.query<ConsumptionRequestDTO>(
        `
          UPDATE consumption_requests
          SET
            status = 'rejected',
            approved_at = NULL,
            rejected_at = CURRENT_TIMESTAMP,
            processed_by_user_id = $2,
            rejection_reason = $3,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
          RETURNING *
        `,
        [input.requestId, input.processedByUserId, input.rejectionReason || null],
      );

      await client.query("COMMIT");
      return updatedResult.rows[0];
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

export const consumptionRequestRepository = new ConsumptionRequestRepository();