import type { FastifyReply, FastifyRequest } from "fastify";
import { PointsRevocationError, pointsRevocationRepository } from "../repositories/pointsRevocationRepository.js";
import { collectPilotMetrics } from "../scripts/pilotMetrics.js";
import { isAdmin } from "../utils/admin.js";
import { isDbPoolTimeout, sendDbBusy } from "../utils/dbErrors.js";

const REVOCATION_ERROR_STATUS: Record<string, number> = {
  NO_LOYALTY_CARD: 404,
  REQUEST_NOT_FOR_USER_BAR: 400,
  REVOCATION_EXCEEDS_ALLOCATION: 409,
  NOTHING_TO_REVOKE: 409,
};
const MAX_REVOCATION_POINTS = 1_000_000;

export class AdminController {
  async revokePoints(request: FastifyRequest, reply: FastifyReply) {
    try {
      const adminId = (request as any).userId;
      if (!adminId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      if (!isAdmin(adminId)) {
        return reply.status(403).send({ success: false, error: "Accesso negato: richiesto ruolo admin", code: "FORBIDDEN" });
      }

      const body = (request.body as {
        userId?: string;
        barId?: string;
        consumptionRequestId?: string;
        pointsAmount?: number | string;
        reason?: string;
      } | undefined) || {};

      const { userId, barId, reason } = body;
      const pointsAmount = Number(body.pointsAmount);

      if (!userId || !barId) {
        return reply.status(400).send({ success: false, error: "userId e barId sono obbligatori", code: "MISSING_PARAMS" });
      }
      if (!reason || String(reason).trim().length < 5) {
        return reply.status(400).send({ success: false, error: "reason è obbligatoria (minimo 5 caratteri)", code: "REASON_REQUIRED" });
      }
      if (!Number.isInteger(pointsAmount) || pointsAmount < 1 || pointsAmount > MAX_REVOCATION_POINTS) {
        return reply.status(400).send({ success: false, error: "pointsAmount deve essere un intero positivo", code: "INVALID_POINTS_AMOUNT" });
      }

      const revocation = await pointsRevocationRepository.create({
        userId,
        barId,
        consumptionRequestId: body.consumptionRequestId || null,
        pointsAmount,
        reason: String(reason).trim(),
        revokedByAdminId: adminId,
      });

      return reply.status(201).send({ success: true, data: revocation });
    } catch (error) {
      if (error instanceof PointsRevocationError) {
        return reply
          .status(REVOCATION_ERROR_STATUS[error.code] ?? 400)
          .send({ success: false, error: error.message, code: error.code });
      }
      // userId o barId inesistenti (vincolo di chiave esterna)
      if ((error as { code?: string })?.code === "23503") {
        return reply.status(404).send({ success: false, error: "Utente o locale inesistente", code: "NOT_FOUND" });
      }
      if (isDbPoolTimeout(error)) return sendDbBusy(reply);
      console.error("❌ Errore revoca punti:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "REVOKE_POINTS_ERROR" });
    }
  }

  async getPilotMetrics(request: FastifyRequest, reply: FastifyReply) {
    try {
      const adminId = (request as any).userId;
      if (!adminId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      if (!isAdmin(adminId)) {
        return reply.status(403).send({ success: false, error: "Accesso negato: richiesto ruolo admin", code: "FORBIDDEN" });
      }

      const metrics = await collectPilotMetrics();
      return reply.status(200).send({ success: true, data: metrics });
    } catch (error) {
      console.error("❌ Errore metriche pilota:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "PILOT_METRICS_ERROR" });
    }
  }
}

export const adminController = new AdminController();
