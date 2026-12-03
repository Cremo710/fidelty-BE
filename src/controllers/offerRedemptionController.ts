import type { FastifyReply, FastifyRequest } from "fastify";
import { ulid } from "ulid";
import { barRepository } from "../repositories/barRepository.js";
import { offerRepository } from "../repositories/offerRepository.js";
import {
  offerRedemptionRepository,
  type OfferRedemptionWithOfferDTO,
} from "../repositories/offerRedemptionRepository.js";
import { databaseService } from "../services/databaseService.js";
import { offerRedemptionTokenService } from "../services/offerRedemptionTokenService.js";
import { resolveOwnedBarForRequest } from "../utils/ownedBarResolver.js";
import { isDbPoolTimeout, sendDbBusy } from "../utils/dbErrors.js";
import type { PoolClient } from "pg";
import { getTierIndexFromPoints, getTierProgress } from "../utils/loyaltyTiers.js";

const QR_TTL_MS = 10 * 60 * 1000;

const serializeRedemption = (redemption: OfferRedemptionWithOfferDTO) => ({
  id: redemption.id,
  offerId: redemption.offer_id,
  offerTitle: redemption.offer_title,
  offerDescription: redemption.offer_description,
  userId: redemption.user_id,
  userName: redemption.user_name,
  userEmail: redemption.user_email,
  barId: redemption.bar_id,
  status: redemption.status,
  pointsAmount: Number(redemption.points_amount) || 0,
  expiresAt: redemption.expires_at,
  frozenAt: redemption.frozen_at,
  redeemedAt: redemption.redeemed_at,
});

const serializeRedemptionStatus = (redemption: OfferRedemptionWithOfferDTO) => ({
  redemptionId: redemption.id,
  status: redemption.status,
  expiresAt: redemption.expires_at,
  redeemedAt: redemption.redeemed_at,
  offer: {
    id: redemption.offer_id,
    title: redemption.offer_title,
    description: redemption.offer_description,
  },
  customer: {
    id: redemption.user_id,
    name: redemption.user_name,
  },
  pointsRedeemed: Number(redemption.points_amount) || 0,
});

export class OfferRedemptionController {
  async getContext(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = request.userId;
      const { barId } = (request.params as { barId?: string }) || {};

      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      if (!barId) {
        return reply.status(400).send({ success: false, error: "barId mancante", code: "MISSING_BAR_ID" });
      }

      await offerRedemptionRepository.expireStaleRedemptions({ userId, barId });

      const [pointsSnapshot, activeRedemptions] = await Promise.all([
        offerRedemptionRepository.getUserBarPointsSnapshot(userId, barId),
        offerRedemptionRepository.listActiveByUserBar(userId, barId),
      ]);

      return reply.status(200).send({
        success: true,
        data: {
          totalPoints: pointsSnapshot?.totalPoints || 0,
          lifetimePoints: pointsSnapshot?.lifetimePoints || 0,
          loyalty: getTierProgress(pointsSnapshot?.lifetimePoints || 0),
          frozenPoints: pointsSnapshot?.frozenPoints || 0,
          availablePoints: pointsSnapshot?.availablePoints || 0,
          hasLoyaltyCard: Boolean(pointsSnapshot),
          activeRedemptions: activeRedemptions.map(serializeRedemption),
        },
      });
    } catch (error) {
      console.error("❌ Errore offerRedemptionController.ts:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "REDEMPTION_CONTEXT_ERROR" });
    }
  }

  async create(request: FastifyRequest, reply: FastifyReply) {
    const client = await databaseService.getPool().connect();

    try {
      const userId = request.userId;
      const { offerId } = (request.params as { offerId?: string }) || {};

      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      if (!offerId) {
        return reply.status(400).send({ success: false, error: "offerId mancante", code: "MISSING_OFFER_ID" });
      }

      await client.query("BEGIN");
      await offerRedemptionRepository.expireStaleRedemptions({ userId }, client);

      const offer = await offerRepository.findById(offerId, client);
      if (!offer || !offer.is_active) {
        await client.query("ROLLBACK");
        return reply.status(404).send({ success: false, error: "Offerta non disponibile", code: "OFFER_NOT_FOUND" });
      }

      if (offer.valid_from && new Date(offer.valid_from).getTime() > Date.now()) {
        await client.query("ROLLBACK");
        return reply.status(409).send({ success: false, error: "Offerta non ancora attiva", code: "OFFER_NOT_ACTIVE_YET" });
      }

      if (offer.valid_until && new Date(offer.valid_until).getTime() < Date.now()) {
        await client.query("ROLLBACK");
        return reply.status(409).send({ success: false, error: "Offerta scaduta", code: "OFFER_EXPIRED" });
      }

      const existingRedemption = await (async () => {
        // Lock per utente/bar: richieste simultanee non possono congelare più punti di quelli disponibili
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`redemption:${userId}:${offer.bar_id}`]);
        return offerRedemptionRepository.findActiveByUserBarOffer(
          client,
          userId,
          offer.bar_id,
          offerId,
        );
      })();

      if (existingRedemption) {
        await client.query("COMMIT");

        return reply.status(200).send({
          success: true,
          data: {
            ...serializeRedemption(existingRedemption),
            qrToken: offerRedemptionTokenService.generateToken(
              {
                redemptionId: existingRedemption.id,
                userId: existingRedemption.user_id,
                barId: existingRedemption.bar_id,
                offerId: existingRedemption.offer_id,
                nonce: existingRedemption.qr_nonce,
              },
              new Date(existingRedemption.expires_at),
            ),
            totalPoints: null,
            frozenPoints: null,
            availablePoints: null,
            alreadyFrozen: true,
          },
        });
      }

      const pointsSnapshot = await offerRedemptionRepository.getUserBarPointsSnapshot(userId, offer.bar_id, client);
      if (!pointsSnapshot) {
        await client.query("ROLLBACK");
        return reply.status(404).send({ success: false, error: "Nessuna loyalty card disponibile per questo bar", code: "LOYALTY_CARD_NOT_FOUND" });
      }

      const requiredLevel = offer.required_loyalty_level ?? 0;
      if (requiredLevel > 0) {
        const userLevel = getTierIndexFromPoints(pointsSnapshot.lifetimePoints);
        if (userLevel < requiredLevel) {
          await client.query("ROLLBACK");
          return reply.status(409).send({
            success: false,
            error: "Livello di fedeltà insufficiente per riscattare questa offerta",
            code: "INSUFFICIENT_LOYALTY_LEVEL",
            data: { currentLevel: userLevel, requiredLevel },
          });
        }
      }

      if (pointsSnapshot.availablePoints < offer.points_required) {
        await client.query("ROLLBACK");
        return reply.status(409).send({
          success: false,
          error: "Punti insufficienti per riscattare l'offerta",
          code: "INSUFFICIENT_POINTS",
          data: {
            availablePoints: pointsSnapshot.availablePoints,
            requiredPoints: offer.points_required,
          },
        });
      }

      const expiresAt = new Date(Date.now() + QR_TTL_MS);
      const nonce = ulid();
      const redemption = await offerRedemptionRepository.createFrozenRedemption(client, {
        userId,
        barId: offer.bar_id,
        offerId: offer.id,
        pointsAmount: offer.points_required,
        expiresAt,
        nonce,
      });

      await offerRedemptionRepository.logEvent(client, redemption.id, "frozen", userId, {
        offerId: offer.id,
        pointsAmount: offer.points_required,
        expiresAt: expiresAt.toISOString(),
      });

      await client.query("COMMIT");

      return reply.status(201).send({
        success: true,
        data: {
          id: redemption.id,
          offerId: offer.id,
          offerTitle: offer.title,
          offerDescription: offer.description,
          userId,
          barId: offer.bar_id,
          status: redemption.status,
          pointsAmount: offer.points_required,
          expiresAt,
          qrToken: offerRedemptionTokenService.generateToken(
            {
              redemptionId: redemption.id,
              userId,
              barId: offer.bar_id,
              offerId: offer.id,
              nonce,
            },
            expiresAt,
          ),
          totalPoints: pointsSnapshot.totalPoints,
          frozenPoints: pointsSnapshot.frozenPoints + offer.points_required,
          availablePoints: pointsSnapshot.availablePoints - offer.points_required,
          alreadyFrozen: false,
        },
      });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("❌ Errore offerRedemptionController.ts:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "CREATE_REDEMPTION_ERROR" });
    } finally {
      client.release();
    }
  }

  async getStatus(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = request.userId;
      const { redemptionId } = (request.params as { redemptionId?: string }) || {};

      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      if (!redemptionId) {
        return reply.status(400).send({ success: false, error: "redemptionId mancante", code: "MISSING_REDEMPTION_ID" });
      }

      await offerRedemptionRepository.expireStaleRedemptions({ redemptionId });
      const redemption = await offerRedemptionRepository.findById(databaseService.getPool(), redemptionId);

      if (!redemption) {
        return reply.status(404).send({ success: false, error: "Riscatto non trovato", code: "REDEMPTION_NOT_FOUND" });
      }

      if (redemption.user_id !== userId) {
        return reply.status(403).send({ success: false, error: "Accesso non consentito", code: "REDEMPTION_FORBIDDEN" });
      }

      return reply.status(200).send({
        success: true,
        data: serializeRedemptionStatus(redemption),
      });
    } catch (error) {
      console.error("❌ Errore offerRedemptionController.ts:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "REDEMPTION_STATUS_ERROR" });
    }
  }

  async validateQr(request: FastifyRequest, reply: FastifyReply) {
    // La connessione si prende solo dopo i controlli preliminari: resolveOwnedBarForRequest usa
    // il pool, e tenere un client mentre se ne chiede un altro può esaurirlo sotto carico.
    let client: PoolClient | null = null;
    let inTransaction = false;

    try {
      const validatorUserId = request.userId;
      const { qrToken } = (request.body as { qrToken?: string }) || {};

      if (!validatorUserId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      if (!qrToken) {
        return reply.status(400).send({ success: false, error: "QR token mancante", code: "MISSING_QR_TOKEN" });
      }

      const payload = offerRedemptionTokenService.verifyToken(qrToken);
      if (!payload || payload.type !== "offer-redemption") {
        return reply.status(400).send({ success: false, error: "QR non valido o manomesso", code: "INVALID_QR_TOKEN" });
      }

      const bar = await resolveOwnedBarForRequest(request);
      if (!bar) {
        return reply.status(404).send({ success: false, error: "Bar non trovato", code: "BAR_NOT_FOUND" });
      }

      if (payload.barId !== bar.id) {
        return reply.status(403).send({ success: false, error: "QR destinato a un altro bar", code: "WRONG_BAR" });
      }

      // payload.userId è firmato e più avanti confrontato con redemption.user_id
      if (payload.userId === validatorUserId) {
        return reply.status(403).send({ success: false, error: "Non puoi validare un tuo riscatto", code: "SELF_VALIDATION_NOT_ALLOWED" });
      }

      // Da qui serve la transazione: una sola connessione, rilasciata nel finally
      const tx = await databaseService.getPool().connect();
      client = tx;
      await tx.query("BEGIN");
      inTransaction = true;
      await offerRedemptionRepository.expireStaleRedemptions({ redemptionId: payload.redemptionId }, tx);

      const redemption = await offerRedemptionRepository.findByIdForUpdate(tx, payload.redemptionId);
      if (!redemption) {
        await tx.query("COMMIT");
        inTransaction = false;
        return reply.status(404).send({ success: false, error: "Riscatto non trovato", code: "REDEMPTION_NOT_FOUND" });
      }

      // Un rifiuto non tocca punti né riscatti (al massimo marca il riscatto come scaduto):
      // si conferma con COMMIT, così l'evento di audit e lo stato "expired" restano registrati.
      // Prima un ROLLBACK cancellava entrambi.
      const reject = async (
        reason: string,
        status: number,
        body: { error: string; code: string },
        extra: Record<string, unknown> = {},
      ) => {
        await offerRedemptionRepository.logEvent(tx, redemption.id, "validation_rejected", validatorUserId, {
          reason,
          ...extra,
        });
        await tx.query("COMMIT");
        inTransaction = false;
        return reply.status(status).send({ success: false, ...body });
      };

      const payloadMismatch = (
        redemption.bar_id !== payload.barId
        || redemption.offer_id !== payload.offerId
        || redemption.user_id !== payload.userId
        || redemption.qr_nonce !== payload.nonce
      );

      if (payloadMismatch) {
        return reject("payload_mismatch", 400, { error: "QR non valido o manomesso", code: "INVALID_QR_TOKEN" });
      }

      if (redemption.status === "redeemed") {
        return reject("already_redeemed", 409, { error: "QR già utilizzato", code: "QR_ALREADY_USED" });
      }

      if (redemption.status === "expired" || new Date(redemption.expires_at).getTime() <= Date.now()) {
        if (redemption.status === "frozen") {
          await offerRedemptionRepository.markExpired(tx, redemption.id);
        }
        return reject("expired", 410, { error: "QR scaduto", code: "QR_EXPIRED" });
      }

      if (redemption.status !== "frozen") {
        return reject(
          "invalid_status",
          409,
          { error: "Riscatto non validabile", code: "REDEMPTION_NOT_VALIDATABLE" },
          { status: redemption.status },
        );
      }

      const lockedCard = await offerRedemptionRepository.getLockedLoyaltyCard(tx, redemption.user_id, redemption.bar_id);
      if (!lockedCard || lockedCard.points < redemption.points_amount) {
        return reject("insufficient_underlying_points", 409, {
          error: "Saldo punti incoerente, impossibile validare",
          code: "LOYALTY_POINTS_INCONSISTENT",
        });
      }

      const remainingPoints = await offerRedemptionRepository.deductLoyaltyCardPoints(
        tx,
        redemption.user_id,
        redemption.bar_id,
        redemption.points_amount,
      );

      await offerRedemptionRepository.markRedeemed(tx, redemption.id, validatorUserId);
      await offerRedemptionRepository.logEvent(tx, redemption.id, "validated", validatorUserId, {
        pointsRedeemed: redemption.points_amount,
        remainingPoints,
      });

      await tx.query("COMMIT");
      inTransaction = false;

      return reply.status(200).send({
        success: true,
        data: {
          ...serializeRedemptionStatus({
            ...redemption,
            redeemed_at: new Date(),
          }),
          // Al personale che convalida basta il nome del cliente
          customer: {
            name: redemption.user_name,
          },
          redeemedAt: new Date().toISOString(),
        },
      });
    } catch (error) {
      if (client && inTransaction) {
        // Un ROLLBACK su connessione rotta non deve nascondere l'errore originale
        await client.query("ROLLBACK").catch(() => undefined);
      }
      if (isDbPoolTimeout(error)) {
        return sendDbBusy(reply);
      }
      console.error("❌ Errore offerRedemptionController.ts:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "VALIDATE_REDEMPTION_ERROR" });
    } finally {
      client?.release();
    }
  }
}

export const offerRedemptionController = new OfferRedemptionController();