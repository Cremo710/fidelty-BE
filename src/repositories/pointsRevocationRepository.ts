import { ulid } from "ulid";
import { databaseService } from "../services/databaseService.js";

export interface PointsRevocationDTO {
  id: string;
  user_id: string;
  bar_id: string;
  consumption_request_id: string | null;
  points_amount: number;
  reason: string;
  revoked_by_admin_id: string;
  created_at: Date;
}

export type PointsRevocationErrorCode =
  | "NO_LOYALTY_CARD"
  | "REQUEST_NOT_FOR_USER_BAR"
  | "REVOCATION_EXCEEDS_ALLOCATION"
  | "NOTHING_TO_REVOKE";

export class PointsRevocationError extends Error {
  constructor(readonly code: PointsRevocationErrorCode, message: string) {
    super(message);
  }
}

export class PointsRevocationRepository {
  /**
   * Revoca punti a un utente in un locale.
   * - la carta viene bloccata (FOR UPDATE): due revoche concorrenti non scalano due volte lo stesso saldo;
   * - se la revoca riguarda uno scontrino, l'utente deve aver ricevuto punti da quello scontrino
   *   (come partecipante se lo scontrino è diviso, altrimenti come richiedente) e il totale revocato
   *   a lui su quello scontrino non può superare la sua quota;
   * - si scala al massimo il saldo attuale, e la revoca registra i punti effettivamente tolti.
   */
  async create(input: {
    userId: string;
    barId: string;
    consumptionRequestId?: string | null;
    pointsAmount: number;
    reason: string;
    revokedByAdminId: string;
  }): Promise<PointsRevocationDTO> {
    const client = await databaseService.getPool().connect();

    try {
      await client.query("BEGIN");

      const card = await client.query<{ points: number }>(
        `SELECT points
         FROM loyalty_cards
         WHERE user_id = $1 AND bar_id = $2
         FOR UPDATE`,
        [input.userId, input.barId],
      );
      if (card.rows.length === 0) {
        throw new PointsRevocationError("NO_LOYALTY_CARD", "L'utente non ha una carta fedeltà in questo locale");
      }
      const currentPoints = Number(card.rows[0].points) || 0;

      const requestId = input.consumptionRequestId || null;
      if (requestId) {
        // Quota dell'utente su quello scontrino: quella da partecipante se lo scontrino è diviso,
        // altrimenti points_preview se è lui il richiedente
        const allocation = await client.query<{ allocated: number | null }>(
          `SELECT CASE
                    WHEN EXISTS (SELECT 1 FROM consumption_request_participants p WHERE p.request_id = cr.id)
                      THEN (SELECT p.points_allocated
                            FROM consumption_request_participants p
                            WHERE p.request_id = cr.id AND p.user_id = $2)
                    WHEN cr.requester_user_id = $2 THEN cr.points_preview
                    ELSE NULL
                  END AS allocated
           FROM consumption_requests cr
           WHERE cr.id = $1 AND cr.bar_id = $3 AND cr.status IN ('approved', 'credited')
           FOR UPDATE OF cr`,
          [requestId, input.userId, input.barId],
        );
        const allocated = allocation.rows[0]?.allocated;
        if (allocated === null || allocated === undefined) {
          throw new PointsRevocationError(
            "REQUEST_NOT_FOR_USER_BAR",
            "Lo scontrino non ha assegnato punti a questo utente in questo locale",
          );
        }

        const previous = await client.query<{ total: string }>(
          `SELECT COALESCE(SUM(points_amount), 0) AS total
           FROM points_revocations
           WHERE consumption_request_id = $1 AND user_id = $2`,
          [requestId, input.userId],
        );
        const alreadyRevoked = Number(previous.rows[0]?.total ?? 0);
        if (alreadyRevoked + input.pointsAmount > Number(allocated)) {
          throw new PointsRevocationError(
            "REVOCATION_EXCEEDS_ALLOCATION",
            `Su questo scontrino restano revocabili ${Math.max(0, Number(allocated) - alreadyRevoked)} punti`,
          );
        }
      }

      const applied = Math.min(input.pointsAmount, currentPoints);
      if (applied <= 0) {
        throw new PointsRevocationError("NOTHING_TO_REVOKE", "Il saldo dell'utente in questo locale è già a zero");
      }

      await client.query(
        `UPDATE loyalty_cards
         SET points          = points - $1,
             lifetime_points = GREATEST(lifetime_points - $1, 0),
             updated_at      = CURRENT_TIMESTAMP
         WHERE user_id = $2 AND bar_id = $3`,
        [applied, input.userId, input.barId],
      );

      const revocation = await client.query<PointsRevocationDTO>(
        `INSERT INTO points_revocations
           (id, user_id, bar_id, consumption_request_id, points_amount, reason, revoked_by_admin_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING *`,
        [ulid(), input.userId, input.barId, requestId, applied, input.reason, input.revokedByAdminId],
      );

      await client.query("COMMIT");
      return revocation.rows[0];
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listByUserAndBar(userId: string, barId: string): Promise<PointsRevocationDTO[]> {
    const result = await databaseService.getPool().query(
      `SELECT * FROM points_revocations
       WHERE user_id = $1 AND bar_id = $2
       ORDER BY created_at DESC`,
      [userId, barId],
    );
    return result.rows;
  }
}

export const pointsRevocationRepository = new PointsRevocationRepository();
