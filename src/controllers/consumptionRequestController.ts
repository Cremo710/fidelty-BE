import { FastifyReply, FastifyRequest } from "fastify";
import { createHash } from "crypto";
import { barRepository } from "../repositories/barRepository.js";
import { evaluatePivaBarGate } from "../services/pivaBarGate.js";
import { consumptionRequestRepository, type ConsumptionRequestDTO, type ConsumptionRequestWithBarDTO } from "../repositories/consumptionRequestRepository.js";
import { offerRedemptionRepository } from "../repositories/offerRedemptionRepository.js";
import { userRepository } from "../repositories/userRepository.js";
import { consumptionNotificationService } from "../services/consumptionNotificationService.js";
import { resolveOwnedBarForRequest } from "../utils/ownedBarResolver.js";
import { barConfigRepository } from "../repositories/barConfigRepository.js";
import { platformConfigRepository } from "../repositories/platformConfigRepository.js";
import { semaphoreService } from "../services/semaphoreService.js";
import { databaseService } from "../services/databaseService.js";
import { extractDocId, extractReceiptFields } from "../services/visionOcrService.js";
import { isValidItalianVatNumber, RECEIPT_VALIDATION_CONFIG, validateReceiptOcr } from "../services/receiptValidation.js";
import { checkImageContent, deleteCloudinaryImageByUrl, getSignedCloudinaryUrl, uploadReceiptImage } from "../utils/imageUpload.js";
import { splitPointsEqually } from "../utils/pointsAllocation.js";
import { findBarStaffUserIds, isBarStaff } from "../utils/barStaff.js";
import { DailyPointsCapError, findDailyCapViolation } from "../repositories/dailyPointsRepository.js";
import { parseManualCreditAmount, parseManualCreditNote } from "../utils/manualCreditInput.js";
import { DB_BUSY_RETRY_AFTER_SECONDS, isDbPoolTimeout, sendDbBusy } from "../utils/dbErrors.js";
import { hasBarPermission } from "../utils/barPermissions.js";

const RECEIPT_IMAGE_RETENTION_DAYS = Number(process.env.RECEIPT_IMAGE_RETENTION_DAYS || 90);

const QR_PREFIX = "FIDELTY_BAR:";
const MANUAL_CREDIT_MAX_AMOUNT = 100; // € per singolo accredito manuale del barista
// Un accredito identico (stesso cliente, stesso importo) entro questa finestra è un doppio tap
const MANUAL_CREDIT_DUPLICATE_WINDOW_SECONDS = 60;
const BAR_BUSY_MESSAGE = "Il locale sta ricevendo molte richieste. Riprova tra qualche secondo.";

const RECEIPT_CODE_RE = /^[0-9A-Za-z]{4}-[0-9A-Za-z]{4}$/;

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
const getDistanceMeters = (lat1: number, lon1: number, lat2: number, lon2: number) => {
  const earthRadiusMeters = 6371000;
  const deltaLat = toRadians(lat2 - lat1);
  const deltaLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(deltaLon / 2) ** 2;

  return earthRadiusMeters * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const getConsumptionRequestMaxDistanceMeters = () => {
  const rawValue = Number.parseInt(process.env.CONSUMPTION_REQUEST_MAX_DISTANCE_METERS || "", 10);
  return Number.isFinite(rawValue) && rawValue > 0 ? rawValue : 100; // default changed to 100 m
};

type RequesterActivityItem = {
  id: string;
  type: "request_submitted" | "points_earned" | "request_rejected" | "offer_redeemed" | "offer_validated";
  createdAt: Date;
  amount?: number;
  pointsPreview?: number;
  pointsRedeemed?: number;
  rejectionReason?: string | null;
  status?: "frozen" | "redeemed" | "expired" | "cancelled";
  expiresAt?: Date;
  bar: {
    id: string;
    name: string | null;
    logo?: string | null;
    businessName?: string | null;
    address?: string | null;
    piva?: string | null;
  };
  offer?: {
    id: string;
    title: string | null;
    description: string | null;
  };
};

const parseBarQrValue = (rawValue: string): string | null => {
  if (!rawValue || typeof rawValue !== "string") {
    return null;
  }

  const normalized = rawValue.trim();
  if (!normalized) {
    return null;
  }

  if (normalized.startsWith(QR_PREFIX)) {
    return normalized.slice(QR_PREFIX.length).trim() || null;
  }

  return normalized;
};

const MAX_REJECTION_REASON_LENGTH = 500;

export class ConsumptionRequestController {
  private async cleanupExpiredUnusedOcrSessions(limit = 30): Promise<void> {
    const pool = databaseService.getPool();

    // Conservazione limitata (GDPR): elimina le foto degli scontrini già elaborati dopo N giorni
    const retained = await pool.query<{ id: string; image_url: string }>(
      `SELECT id, image_url
       FROM receipt_ocr_sessions
       WHERE image_url IS NOT NULL
         AND consumed_at IS NOT NULL
         AND created_at < NOW() - ($1::int * INTERVAL '1 day')
       LIMIT $2`,
      [RECEIPT_IMAGE_RETENTION_DAYS, limit],
    );
    const purgedIds: string[] = [];
    for (const row of retained.rows) {
      if (await deleteCloudinaryImageByUrl(row.image_url)) {
        purgedIds.push(row.id);
      }
    }
    if (purgedIds.length > 0) {
      await pool.query(
        "UPDATE receipt_ocr_sessions SET image_url = NULL WHERE id = ANY($1::varchar[])",
        [purgedIds],
      );
    }
    const expiredResult = await pool.query<{ id: string; image_url: string | null }>(
      `SELECT id, image_url
       FROM receipt_ocr_sessions
       WHERE consumed_at IS NULL
         AND expires_at < NOW()
       ORDER BY expires_at ASC
       LIMIT $1`,
      [limit],
    );

    if (expiredResult.rows.length === 0) {
      return;
    }

    const deletableSessionIds: string[] = [];
    for (const row of expiredResult.rows) {
      if (!row.image_url) {
        deletableSessionIds.push(row.id);
        continue;
      }

      const deleted = await deleteCloudinaryImageByUrl(row.image_url);
      if (deleted) {
        deletableSessionIds.push(row.id);
      }
    }

    if (deletableSessionIds.length > 0) {
      await pool.query(
        "DELETE FROM receipt_ocr_sessions WHERE id = ANY($1::varchar[])",
        [deletableSessionIds],
      );
    }
  }

  private buildRequesterActivityFeed(
    requests: ConsumptionRequestWithBarDTO[],
    offerRedemptions: Awaited<ReturnType<typeof offerRedemptionRepository.listActivityByUserId>>,
  ) {
    const requestItems = requests.flatMap((request) => {
      const bar = {
        id: request.bar_id,
        name: request.bar_name,
        businessName: request.bar_business_name,
        address: request.bar_address,
        logo: request.bar_logo,
        piva: request.bar_piva,
      };

      const items: RequesterActivityItem[] = [
        {
          id: `${request.id}-submitted`,
          type: "request_submitted",
          createdAt: request.created_at,
          amount: Number.parseFloat(request.amount),
          pointsPreview: request.points_preview,
          rejectionReason: request.rejection_reason,
          bar,
        },
      ];

      if ((request.status === "approved" || request.status === "credited") && (request.approved_at || request.created_at)) {
        items.push({
          id: `${request.id}-approved`,
          type: "points_earned",
          createdAt: request.approved_at || request.created_at,
          amount: Number.parseFloat(request.amount),
          pointsPreview: request.points_preview,
          bar,
        });
      }

      if (request.status === "rejected" && request.rejected_at) {
        items.push({
          id: `${request.id}-rejected`,
          type: "request_rejected",
          createdAt: request.rejected_at,
          amount: Number.parseFloat(request.amount),
          pointsPreview: request.points_preview,
          rejectionReason: request.rejection_reason,
          bar,
        });
      }

      return items;
    });

    const offerItems = offerRedemptions.flatMap((redemption) => {
      const bar = {
        id: redemption.bar_id,
        name: redemption.bar_name,
        logo: redemption.bar_logo,
      };

      const offer = {
        id: redemption.offer_id,
        title: redemption.offer_title,
        description: redemption.offer_description,
      };

      const items: RequesterActivityItem[] = [
        {
          id: `${redemption.id}-frozen`,
          type: "offer_redeemed",
          createdAt: redemption.frozen_at || redemption.created_at,
          pointsRedeemed: Number(redemption.points_amount) || 0,
          status: redemption.status,
          expiresAt: redemption.expires_at,
          bar,
          offer,
        },
      ];

      if (redemption.status === "redeemed" && redemption.redeemed_at) {
        items.push({
          id: `${redemption.id}-validated`,
          type: "offer_validated",
          createdAt: redemption.redeemed_at,
          pointsRedeemed: Number(redemption.points_amount) || 0,
          status: redemption.status,
          bar,
          offer,
        });
      }

      return items;
    });

    return [...requestItems, ...offerItems].sort(
      (first, second) => new Date(second.createdAt).getTime() - new Date(first.createdAt).getTime(),
    );
  }

  private mapRequestResponse(row: ConsumptionRequestDTO | ConsumptionRequestWithBarDTO) {
    const baseResponse = {
      id: row.id,
      status: row.status,
      amount: Number.parseFloat(row.amount),
      pointsPreview: row.points_preview,
      qrCodeValue: row.qr_code_value,
      receiptCode: row.receipt_code_block1 && row.receipt_code_block2
        ? `${row.receipt_code_block1}-${row.receipt_code_block2}`
        : null,
      semaphoreStatus: row.semaphore_status ?? null,
      signalFlags: Array.isArray(row.signal_flags) ? row.signal_flags : [],
      retroactiveFlagged: row.retroactive_flagged ?? false,
      // Solo il nome: email e id del cliente non servono al personale del locale
      requester: {
        name: row.requester_name_snapshot,
      },
      rejectionReason: row.rejection_reason,
      approvedAt: row.approved_at,
      rejectedAt: row.rejected_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };

    if ("bar_name" in row) {
      return {
        ...baseResponse,
        bar: {
          id: row.bar_id,
          name: row.bar_name,
          businessName: row.bar_business_name,
          address: row.bar_address,
          logo: row.bar_logo,
          piva: row.bar_piva,
        },
      };
    }

    return baseResponse;
  }

  async listForRequester(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      // ?barId= opzionale: lo storico di un locale non viene più tagliato dal tetto globale.
      // Le vecchie build dell'app non lo inviano e ricevono il feed completo come prima.
      const rawBarId = (request.query as { barId?: unknown } | undefined)?.barId;
      if (rawBarId !== undefined && (typeof rawBarId !== "string" || !/^[0-9A-Za-z]{1,40}$/.test(rawBarId))) {
        return reply.status(400).send({ success: false, error: "barId non valido", code: "VALIDATION_ERROR" });
      }
      const barId = typeof rawBarId === "string" ? rawBarId : null;

      // Lo storico mostra lo stato dei riscatti: quelli scaduti dell'utente vanno aggiornati prima
      await offerRedemptionRepository.expireStaleRedemptions({ userId, ...(barId ? { barId } : {}) });

      const [requests, offerRedemptions] = await Promise.all([
        consumptionRequestRepository.listByRequesterUserId(userId, barId),
        offerRedemptionRepository.listActivityByUserId(userId, barId),
      ]);

      return reply.status(200).send({
        success: true,
        data: this.buildRequesterActivityFeed(requests, offerRedemptions),
      });
    } catch (error) {
      console.error("❌ Errore consumptionRequestController.ts:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "CONSUMPTION_REQUEST_LIST_ERROR" });
    }
  }

  async resolveBarFromQr(request: FastifyRequest, reply: FastifyReply) {
    try {
      const { code } = (request.query as { code?: string }) || {};
      const vatNumber = parseBarQrValue(code || "");

      if (!vatNumber) {
        return reply.status(400).send({
          success: false,
          error: "Codice QR non valido",
          code: "INVALID_QR_CODE",
        });
      }

      const bar = await barRepository.findByPiva(vatNumber);
      if (!bar) {
        return reply.status(404).send({
          success: false,
          error: "Bar non trovato o non attivo",
          code: "BAR_NOT_FOUND",
        });
      }

      return reply.status(200).send({
        success: true,
        data: {
          id: bar.id,
          qrValue: `${QR_PREFIX}${bar.iva}`,
          piva: bar.iva,
          name: bar.name,
          businessName: bar.merchant_name,
          address: bar.address,
          latitude: bar.latitude,
          longitude: bar.longitude,
          image: bar.image,
          logo: bar.logo,
        },
      });
    } catch (error) {
      console.error("❌ Errore consumptionRequestController:", error);
      return reply.status(500).send({
        success: false,
        error: "Errore interno del server",
        code: "BAR_LOOKUP_ERROR",
      });
    }
  }

  // ── Passo 1 OCR: ricevi foto, estrai campi, persisti sessione ─────────────
  async uploadReceiptForOcr(request: FastifyRequest, reply: FastifyReply) {
    try {
      request.log.info({ event: "receipt_ocr_controller_entry" });

      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      // ── Leggi multipart ────────────────────────────────────────────────────
      let imageBuffer: Buffer | null = null;
      let imageMimeType: string | null = null;
      const fields: Record<string, string> = {};

      const parts = request.parts();
      request.log.info({ event: "receipt_ocr_multipart_parse_start" });
      for await (const part of parts) {
        if (part.type === "field") {
          fields[part.fieldname] = String(part.value).trim();
        } else if (part.type === "file" && part.fieldname === "receipt") {
          const chunks: Buffer[] = [];
          for await (const chunk of part.file) chunks.push(chunk as Buffer);
          imageBuffer = Buffer.concat(chunks);
          imageMimeType = part.mimetype;
        } else if (part.type === "file") {
          // Drena altri file per non bloccare il parser
          for await (const _chunk of part.file) { /* drain */ }
        }
      }

      if (!imageBuffer || imageBuffer.length === 0) {
        return reply.status(400).send({ success: false, error: "Immagine scontrino mancante", code: "MISSING_RECEIPT_IMAGE" });
      }

      const imageContentError = await checkImageContent(imageBuffer);
      if (imageContentError) {
        return reply.status(400).send({ success: false, ...imageContentError });
      }

      // ── Valida bar ─────────────────────────────────────────────────────────
      const barId = fields.barId || "";
      if (!barId) {
        return reply.status(400).send({ success: false, error: "barId mancante", code: "MISSING_BAR_ID" });
      }
      const bar = await barRepository.findById(barId);
      if (!bar) {
        return reply.status(404).send({ success: false, error: "Bar non trovato", code: "BAR_NOT_FOUND" });
      }

      // ── Valida GPS ─────────────────────────────────────────────────────────
      const userLatitude  = Number.parseFloat(fields.userLatitude  || "");
      const userLongitude = Number.parseFloat(fields.userLongitude || "");
      const isMockedLocation = fields.isMockedLocation === "true";

      const barCfg = await barConfigRepository.getByBarId(bar.id);

      if (!Number.isFinite(userLatitude) || !Number.isFinite(userLongitude)) {
        return reply.status(400).send({ success: false, error: "Posizione utente mancante o non valida", code: "USER_LOCATION_REQUIRED" });
      }
      const barLat = Number(bar.latitude);
      const barLon = Number(bar.longitude);
      if (!Number.isFinite(barLat) || !Number.isFinite(barLon)) {
        return reply.status(400).send({ success: false, error: "Questo bar non ha una posizione valida", code: "BAR_LOCATION_UNAVAILABLE" });
      }
      const distMeters = getDistanceMeters(userLatitude, userLongitude, barLat, barLon);
      const maxDist = barCfg.gpsRadiusMeters > 0 ? barCfg.gpsRadiusMeters : getConsumptionRequestMaxDistanceMeters();
      if (distMeters > maxDist) {
        return reply.status(403).send({
          success: false,
          error: "Devi essere vicino al bar per inviare la richiesta",
          code: "USER_TOO_FAR_FROM_BAR",
          data: { distanceMeters: Math.round(distMeters), maxDistanceMeters: maxDist },
        });
      }

      // ── sha256 dell'immagine originale ─────────────────────────────────────
      const imageSha256 = createHash("sha256").update(imageBuffer).digest("hex");

      // ── Controlla duplicato immagine (stessa foto già consumata) ──────────
      const pool = databaseService.getPool();
      // Solo le sessioni già consumate contano: senza il filtro il LIMIT 1 poteva restituire una
      // sessione non consumata (stessa foto caricata due volte) e nascondere quella consumata.
      const dupImage = await pool.query<{ id: string }>(
        "SELECT id FROM receipt_ocr_sessions WHERE image_sha256 = $1 AND consumed_at IS NOT NULL LIMIT 1",
        [imageSha256],
      );
      if (dupImage.rows.length > 0) {
        return reply.status(409).send({
          success: false,
          error: "Questa foto scontrino è già stata utilizzata.",
          code: "DUPLICATE_IMAGE",
        });
      }

      // ── OCR ────────────────────────────────────────────────────────────────
      const ocrResult = await extractReceiptFields(imageBuffer);
      const docIdCandidate = extractDocId(ocrResult.rawText);
      // Solo metadati: niente testo dello scontrino né valori letti (dati personali e d'acquisto)
      console.log("[receipt_ocr_result]", JSON.stringify({
        fieldsFound: {
          amount: ocrResult.amount.value !== null,
          vatNumber: ocrResult.vatNumber.value !== null,
          docId: ocrResult.docId.value !== null,
          date: ocrResult.date.value !== null,
        },
        confidence: {
          amount: ocrResult.amount.confidence,
          vatNumber: ocrResult.vatNumber.confidence,
          docId: ocrResult.docId.confidence,
          date: ocrResult.date.confidence,
        },
        docIdRule: docIdCandidate?.rule ?? null,
        docIdScore: docIdCandidate?.score ?? null,
        durationMs: ocrResult.durationMs,
        mappedFields: ["amount", "docId", "date", "vatNumber", "fieldsFound", "durationMs"],
      }));
      if (!ocrResult.rawText.trim()) {
        request.log.warn({ event: "receipt_ocr_rejected", code: "RECEIPT_OCR_NO_TEXT" });
        return reply.status(422).send({
          success: false,
          error: "Non siamo riusciti a leggere lo scontrino. Scatta una nuova foto più nitida e illuminata.",
          code: "RECEIPT_OCR_NO_TEXT",
        });
      }

      const validation = validateReceiptOcr(ocrResult);
      if (!validation.valid) {
        // Solo il codice del motivo (nessun dato dello scontrino): dice subito perché è stato rifiutato
        request.log.warn({ event: "receipt_ocr_rejected", code: validation.code });
        return reply.status(422).send({
          success: false,
          error: "Non è stato possibile verificare i dati obbligatori dello scontrino. Controlla che la foto sia nitida e riprova.",
          code: validation.code,
          // Limiti configurati, per messaggi precisi nell'app ("più vecchio di 7 giorni", "oltre 2000 €")
          data: {
            maxReceiptAgeDays: RECEIPT_VALIDATION_CONFIG.maxReceiptAgeDays,
            maxAmount: RECEIPT_VALIDATION_CONFIG.maxAmount,
          },
        });
      }

      const normalizedReceipt = validation.data;
      const fieldsFound = normalizedReceipt.fieldsFound;
      const mappedOcrData = {
        amount: normalizedReceipt.amount,
        docId: normalizedReceipt.docId,
        date: normalizedReceipt.receiptDate,
        vatNumber: normalizedReceipt.vatNumber,
        fieldsFound,
        durationMs: ocrResult.durationMs,
      };

      // ── Gate P.IVA: blocca prima di qualsiasi persistenza/accredito ─────────
      const extractedVatNumber = normalizedReceipt.vatNumber;
      const gate = await evaluatePivaBarGate(extractedVatNumber, (piva) => barRepository.findByPiva(piva));
      if (gate.blocked) {
        request.log.warn({ event: "receipt_ocr_rejected", code: gate.code });
        return reply.status(gate.status).send({
          success: false,
          error: gate.error,
          code: gate.code,
        });
      }
      const barForVatNumber = gate.bar;

      const duplicateReceipt = await pool.query(
        `SELECT 1 FROM receipt_ocr_identities
         WHERE vat_number = $1 AND doc_id = $2 AND receipt_date = $3 AND amount = $4
         LIMIT 1`,
        [normalizedReceipt.vatNumber, normalizedReceipt.docId, normalizedReceipt.receiptDate, normalizedReceipt.amount],
      );
      if (duplicateReceipt.rows.length > 0) {
        return reply.status(409).send({
          success: false,
          error: "Questo scontrino risulta già utilizzato.",
          code: "DUPLICATE_RECEIPT_IDENTITY",
        });
      }

      // Opportunistic cleanup runs only after a successful OCR validation.
      this.cleanupExpiredUnusedOcrSessions().catch((cleanupError) => {
        console.warn("⚠️ Cleanup sessioni OCR scadute fallito:", (cleanupError as Error).message);
      });

      // ── Upload Cloudinary ──────────────────────────────────────────────────
      let imageUrl: string | null = null;
      try {
        const uploadResult = await uploadReceiptImage(imageBuffer, `receipt-${imageSha256.slice(0, 12)}.jpg`, "fidelty/receipts", "authenticated");
        imageUrl = uploadResult.secure_url;
      } catch (uploadErr) {
        console.warn("⚠️ Upload Cloudinary scontrino fallito (non bloccante):", (uploadErr as Error).message);
      }

      // ── Persisti sessione OCR ──────────────────────────────────────────────
      const { ulid } = await import("ulid");
      const sessionId = ulid();

      await pool.query(
        `INSERT INTO receipt_ocr_sessions (
          id, user_id, bar_id, amount, vat_number, doc_id, receipt_date,
          image_sha256, image_url, raw_text, fields_found, expires_at, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW() + INTERVAL '10 minutes',CURRENT_TIMESTAMP)`,
        [
          sessionId,
          userId,
          bar.id,
          normalizedReceipt.amount,
          normalizedReceipt.vatNumber,
          normalizedReceipt.docId,
          normalizedReceipt.receiptDate,
          imageSha256,
          imageUrl,
          ocrResult.rawText.slice(0, 4000), // limita dimensione raw
          JSON.stringify(fieldsFound),
        ],
      );

      // Lo stesso valore usato al Passo 2: l'anteprima punti nell'app coincide con l'accredito
      const { pointsPerEuro } = await platformConfigRepository.get();

      return reply.status(200).send({
        success: true,
        data: {
          ocrSessionId: sessionId,
          // Campi estratti (solo per visualizzazione — il server li userà dal DB al Passo 2)
          ...mappedOcrData,
          pointsPerEuro,
        },
      });
    } catch (error) {
      request.log.error({
        event: "receipt_ocr_controller_failed",
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      const errorCode = (error as { code?: string } | null)?.code;
      if (errorCode === "OCR_TIMEOUT") {
        return reply.status(504).send({
          success: false,
          error: "La lettura dello scontrino ha impiegato troppo tempo. Riprova con una nuova foto.",
          code: "OCR_TIMEOUT",
        });
      }
      if (errorCode === "OCR_PROCESSING_FAILED") {
        return reply.status(503).send({
          success: false,
          error: "Il servizio di lettura dello scontrino non è disponibile. Riprova tra poco.",
          code: "OCR_PROCESSING_FAILED",
        });
      }
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "OCR_UPLOAD_ERROR" });
    }
  }

  async create(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      const body = (request.body as {
        userLatitude?: number | string;
        userLongitude?: number | string;
        ocrSessionId?: string;
        isMockedLocation?: boolean | string;
        participantPublicIds?: unknown;
      } | undefined) || {};

      if (body.participantPublicIds !== undefined && !Array.isArray(body.participantPublicIds)) {
        return reply.status(400).send({
          success: false,
          error: "Elenco partecipanti non valido",
          code: "INVALID_RECEIPT_PARTICIPANTS",
        });
      }
      const participantPublicIds = (Array.isArray(body.participantPublicIds) ? body.participantPublicIds : [])
        .map((publicId) => typeof publicId === "string" ? publicId.trim().toUpperCase() : "");
      if (
        participantPublicIds.length > 9
        || participantPublicIds.some((publicId) => !publicId)
        || new Set(participantPublicIds).size !== participantPublicIds.length
      ) {
        return reply.status(400).send({
          success: false,
          error: "Seleziona al massimo 9 amici distinti",
          code: "INVALID_RECEIPT_PARTICIPANTS",
        });
      }

      if (!body.ocrSessionId) {
        return reply.status(400).send({
          success: false,
          error: "La foto dello scontrino è obbligatoria",
          code: "OCR_SESSION_REQUIRED",
        });
      }
      if (typeof body.ocrSessionId !== "string" || !/^[0-9A-Za-z]{1,40}$/.test(body.ocrSessionId)) {
        return reply.status(400).send({ success: false, error: "Sessione OCR non trovata", code: "OCR_SESSION_NOT_FOUND" });
      }

      const isMockedLocation = body.isMockedLocation === true || body.isMockedLocation === "true";

      // ── Passo 2 OCR: se presente ocrSessionId, usa i dati dal DB ────────────
      let ocrSession: {
        id: string; user_id: string; bar_id: string;
        amount: string | null; doc_id: string | null;
        vat_number: string | null; receipt_date: string | Date | null;
        image_url: string | null;
      } | null = null;

      if (body.ocrSessionId) {
        const pool = databaseService.getPool();
        const sessionResult = await pool.query(
          `SELECT id, user_id, bar_id, amount, doc_id, image_url,
                  vat_number, receipt_date, fields_found, image_sha256, consumed_at
           FROM receipt_ocr_sessions
           WHERE id = $1`,
          [body.ocrSessionId],
        );

        if (sessionResult.rows.length === 0) {
          return reply.status(400).send({ success: false, error: "Sessione OCR non trovata", code: "OCR_SESSION_NOT_FOUND" });
        }

        const session = sessionResult.rows[0];

        if (session.user_id !== userId) {
          return reply.status(403).send({ success: false, error: "Sessione OCR non valida", code: "OCR_SESSION_INVALID" });
        }
        if (session.consumed_at !== null) {
          return reply.status(409).send({ success: false, error: "Sessione OCR già utilizzata", code: "OCR_SESSION_ALREADY_CONSUMED" });
        }
        const expiresResult = await pool.query<{ expired: boolean }>(
          "SELECT expires_at < NOW() AS expired FROM receipt_ocr_sessions WHERE id = $1",
          [body.ocrSessionId],
        );
        if (expiresResult.rows[0]?.expired) {
          return reply.status(410).send({ success: false, error: "Sessione OCR scaduta. Rifai la foto.", code: "OCR_SESSION_EXPIRED" });
        }

        ocrSession = session;
      }

      if (!ocrSession) {
        return reply.status(400).send({ success: false, error: "Sessione OCR non trovata", code: "OCR_SESSION_NOT_FOUND" });
      }

      const sessionDocId = ocrSession.doc_id?.trim() ?? "";
      const sessionVatNumber = ocrSession.vat_number?.replace(/\D/g, "") ?? "";
      const sessionDate = ocrSession.receipt_date
        ? new Date(ocrSession.receipt_date).toISOString().slice(0, 10)
        : "";
      if (!/^(\d{4}-\d{4}|\d{4})$/.test(sessionDocId)) {
        return reply.status(422).send({
          success: false,
          error: "Non siamo riusciti a leggere il numero del documento. Scatta nuovamente lo scontrino.",
          code: "RECEIPT_DOC_ID_NOT_FOUND",
        });
      }
      if (!isValidItalianVatNumber(sessionVatNumber) || !sessionDate) {
        return reply.status(422).send({
          success: false,
          error: "La sessione OCR non contiene dati di verifica validi. Scatta nuovamente lo scontrino.",
          code: "RECEIPT_OCR_SESSION_INVALID",
        });
      }

      // ── Resolve bar (by barId o dal barId della sessione OCR) ───────────────
      const bar = await barRepository.findById(ocrSession.bar_id);

      if (!bar) {
        return reply.status(404).send({ success: false, error: "Bar non trovato", code: "BAR_NOT_FOUND" });
      }

      const amount = Number.parseFloat(String(ocrSession.amount || ""));
      if (!Number.isFinite(amount) || amount <= 0) {
        return reply.status(400).send({ success: false, error: "Importo non valido", code: "INVALID_AMOUNT" });
      }

      // ── Receipt code: dal doc_id OCR oppure dal body ─────────────────────────
      let receiptCodeBlock1: string | null = null;
      let receiptCodeBlock2: string | null = null;

      if (ocrSession.doc_id && RECEIPT_CODE_RE.test(ocrSession.doc_id)) {
        [receiptCodeBlock1, receiptCodeBlock2] = ocrSession.doc_id.split("-");
      }

      // ── GPS check ────────────────────────────────────────────────────────────
      const userLatitude = typeof body.userLatitude === "number"
        ? body.userLatitude
        : Number.parseFloat(String(body.userLatitude || ""));
      const userLongitude = typeof body.userLongitude === "number"
        ? body.userLongitude
        : Number.parseFloat(String(body.userLongitude || ""));

      const barLatitude = bar.latitude !== null ? Number(bar.latitude) : NaN;
      const barLongitude = bar.longitude !== null ? Number(bar.longitude) : NaN;
      if (!Number.isFinite(barLatitude) || !Number.isFinite(barLongitude)) {
        return reply.status(400).send({ success: false, error: "Questo bar non ha una posizione valida", code: "BAR_LOCATION_UNAVAILABLE" });
      }
      if (!Number.isFinite(userLatitude) || !Number.isFinite(userLongitude)) {
        return reply.status(400).send({ success: false, error: "Posizione utente mancante o non valida", code: "USER_LOCATION_REQUIRED" });
      }

      // Bar-specific GPS radius (from bar_config) or env/default fallback
      const [barCfg, platformConfig, requesterRow] = await Promise.all([
        barConfigRepository.getByBarId(bar.id),
        platformConfigRepository.get(),
        userRepository.findById(userId),
      ]);
      const maxDistanceMeters = barCfg.gpsRadiusMeters > 0
        ? barCfg.gpsRadiusMeters
        : getConsumptionRequestMaxDistanceMeters();

      const distanceMeters = getDistanceMeters(userLatitude, userLongitude, barLatitude, barLongitude);
      if (distanceMeters > maxDistanceMeters) {
        return reply.status(403).send({
          success: false,
          error: "Devi essere vicino al bar per inviare la richiesta",
          code: "USER_TOO_FAR_FROM_BAR",
          data: { distanceMeters: Math.round(distanceMeters), maxDistanceMeters },
        });
      }

      // Titolare e membri attivi del team non possono guadagnare punti nel proprio bar
      if (bar.user_id === userId || await isBarStaff(databaseService.getPool(), bar.id, userId)) {
        return reply.status(400).send({ success: false, error: "Non puoi inviare una richiesta a un bar di cui fai parte", code: "SELF_REQUEST_NOT_ALLOWED" });
      }

      // ── Transazione con lock per utente/bar: valutazione e inserimento sono atomici ──
      const client = await databaseService.getPool().connect();
      let clientReleased = false;
      const releaseClient = () => { if (!clientReleased) { clientReleased = true; client.release(); } };
      let participantUserIds = [userId];
      let evaluation: Awaited<ReturnType<typeof semaphoreService.evaluate>>;
      try {
        await client.query("BEGIN");
        // Se il locale è molto affollato non teniamo occupata una connessione all'infinito in coda al lock
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`consumption:${userId}:${bar.id}`]);
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`consumption-bar:${bar.id}`]);
        if (participantPublicIds.length > 0) {
          const friendsResult = await client.query<{ id: string; public_id: string }>(
            `SELECT u.id, u.public_id
             FROM utenti u
             WHERE u.public_id = ANY($2::varchar[])
               AND u.id <> $1
               AND EXISTS (
                 SELECT 1
                 FROM friendships f
                 WHERE (f.user_id = $1 AND f.friend_id = u.id)
                    OR (f.friend_id = $1 AND f.user_id = u.id)
               )
             ORDER BY array_position($2::varchar[], u.public_id)`,
            [userId, participantPublicIds],
          );
          if (friendsResult.rows.length !== participantPublicIds.length) {
            await client.query("ROLLBACK");
            releaseClient();
            return reply.status(403).send({
              success: false,
              error: "Tutti i partecipanti devono essere amici accettati",
              code: "RECEIPT_PARTICIPANTS_MUST_BE_FRIENDS",
            });
          }
          const friendIds = friendsResult.rows.map((friend) => friend.id);
          const staffParticipants = await findBarStaffUserIds(client, bar.id, friendIds);
          if (staffParticipants.length > 0) {
            await client.query("ROLLBACK");
            releaseClient();
            return reply.status(403).send({
              success: false,
              error: "Il titolare e lo staff del bar non possono ricevere punti da questo scontrino",
              code: "RECEIPT_PARTICIPANT_IS_BAR_STAFF",
            });
          }
          participantUserIds = [userId, ...friendIds];
        }
        evaluation = await semaphoreService.evaluate({
          userId,
          barId: bar.id,
          amount,
          receiptCodeBlock1,
          receiptCodeBlock2,
          barConfig: barCfg,
          client,
          platformConfig,
          // Fase 2 — nuovi campi
          barPiva: bar.iva ?? null,
          ocrVatNumber: ocrSession ? (ocrSession as any).vat_number ?? null : undefined,
          ocrReceiptDate: ocrSession ? (ocrSession as any).receipt_date
            ? new Date((ocrSession as any).receipt_date).toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" })
            : null
            : undefined,
          hasOcrSession: !!ocrSession,
          isMockedLocation,
          imageSha256: ocrSession ? (ocrSession as any).image_sha256 ?? null : null,
          ocrSessionId: ocrSession?.id ?? null,
          ocrFieldsFound: ocrSession && (ocrSession as any).fields_found
            ? {
                amount:    Boolean((ocrSession as any).fields_found?.amount),
                vatNumber: Boolean((ocrSession as any).fields_found?.vatNumber),
                docId:     Boolean((ocrSession as any).fields_found?.docId),
                date:      Boolean((ocrSession as any).fields_found?.date),
              }
            : null,
        });
      } catch (semErr: any) {
        await client.query("ROLLBACK").catch(() => undefined);
        releaseClient();
        if (semErr?.code === "RATE_LIMIT_EXCEEDED") {
          return reply.status(429).send({ success: false, error: semErr.message, code: "RATE_LIMIT_EXCEEDED" });
        }
        throw semErr;
      }

      const isRed       = evaluation.status === "red";
      let isAutoCredit = barCfg.autoCreditEnabled && evaluation.status === "green";
      const pointsPreview = Math.round(amount * platformConfig.pointsPerEuro);
      let participantAllocations: ReturnType<typeof splitPointsEqually>;
      try {
        participantAllocations = splitPointsEqually(pointsPreview, participantUserIds);
        // Il semaforo controlla il tetto giornaliero del solo richiedente. Con lo scontrino diviso
        // anche ogni amico ha il suo tetto: se qualcuno lo supererebbe, niente accredito automatico
        // e la richiesta va al barista, che in approvazione ricontrolla gli stessi tetti.
        // Siamo nella transazione, dopo il lock del locale: due invii non si scavalcano.
        if (isAutoCredit && participantAllocations.length > 1) {
          const capViolation = await findDailyCapViolation(client, {
            barId: bar.id,
            allocations: participantAllocations.map((a) => ({ userId: a.userId, points: a.pointsAllocated })),
            maxPointsPerUserPerDay: platformConfig.maxPointsPerUserPerDay,
            maxPointsPerBarPerDay: platformConfig.maxPointsPerBarPerDay,
          });
          if (capViolation) {
            isAutoCredit = false;
            evaluation = {
              status: "yellow",
              signals: [
                ...evaluation.signals,
                {
                  code: "DAILY_POINTS_CAP",
                  severity: "review",
                  reason: capViolation.scope === "bar"
                    ? "Tetto giornaliero di punti del locale raggiunto: serve l'approvazione."
                    : "Un partecipante ha raggiunto il tetto giornaliero di punti: serve l'approvazione.",
                },
              ],
            };
          }
        }
      } catch (allocationError) {
        // Qui la transazione è aperta con i lock del locale: va chiusa e la connessione restituita
        await client.query("ROLLBACK").catch(() => undefined);
        releaseClient();
        throw allocationError;
      }
      const initialStatus = isRed ? "rejected" : isAutoCredit ? "credited" : "pending";
      const rejectionReason = isRed
        ? (evaluation.signals.find((s) => s.severity === "reject")?.reason ?? "Rifiutato automaticamente.")
        : null;

      // ── Persist request (+ optional auto-credit) nella stessa transazione ─────
      let created: ConsumptionRequestDTO;
      let requester: Awaited<ReturnType<typeof userRepository.findById>>;
      try {
        // Uno scontrino rifiutato in automatico (rosso) non ne "brucia" l'identità: l'utente può
        // ripresentarlo, per esempio dopo aver disattivato la posizione simulata.
        // Il doppio invio della stessa sessione resta bloccato dall'UPDATE su consumed_at più sotto.
        if (!isRed) {
          const identityResult = await client.query(
            `INSERT INTO receipt_ocr_identities (session_id, vat_number, doc_id, receipt_date, amount)
             SELECT id, vat_number, doc_id, receipt_date, amount
             FROM receipt_ocr_sessions
             WHERE id = $1 AND consumed_at IS NULL
             RETURNING session_id`,
            [ocrSession.id],
          );
          if (identityResult.rowCount !== 1) {
            await client.query("ROLLBACK");
            return reply.status(409).send({
              success: false,
              error: "Questo scontrino risulta già utilizzato.",
              code: "DUPLICATE_RECEIPT_IDENTITY",
            });
          }
        }

        requester = requesterRow;
        const insertResult = await client.query(
          `INSERT INTO consumption_requests (
              id, requester_user_id, bar_id, amount, points_preview, status,
              qr_code_value, requester_name_snapshot, requester_email_snapshot,
              receipt_code_block1, receipt_code_block2, receipt_submitted_at,
              semaphore_status, signal_flags, rejection_reason, updated_at
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CURRENT_TIMESTAMP,$12,$13,$14,CURRENT_TIMESTAMP)
           RETURNING *`,
          [
            (await import("ulid")).ulid(),
            userId,
            bar.id,
            amount.toFixed(2),
            pointsPreview,
            initialStatus,
            `${QR_PREFIX}${bar.iva}`,
            requester?.name || null,
            requester?.email || null,
            receiptCodeBlock1,
            receiptCodeBlock2,
            evaluation.status,
            JSON.stringify(evaluation.signals),
            rejectionReason,
          ],
        );
        created = insertResult.rows[0];

        for (const [participantOrder, allocation] of participantAllocations.entries()) {
          await client.query(
            `INSERT INTO consumption_request_participants (
               request_id, user_id, participant_order, points_allocated
             ) VALUES ($1, $2, $3, $4)`,
            // Richiesta rifiutata: i partecipanti restano registrati, ma senza punti assegnati
            [created.id, allocation.userId, participantOrder, isRed ? 0 : allocation.pointsAllocated],
          );
        }

        if (isAutoCredit) {
          const { loyaltyCardRepository } = await import("../repositories/loyaltyCardRepository.js");
          for (const allocation of participantAllocations) {
            await loyaltyCardRepository.upsertCardInTransaction(
              client,
              allocation.userId,
              bar.id,
              allocation.pointsAllocated,
            );
          }

          // Retroactive duplicate flagging (feature flag v1.1)
          if (
            process.env.FEATURE_RETROACTIVE_DUPLICATES === "true" &&
            evaluation.signals.some((s) => s.code === "DUPLICATE")
          ) {
            const dupSignal = evaluation.signals.find((s) => s.code === "DUPLICATE")!;
            if (dupSignal.duplicateRequestId) {
              await consumptionRequestRepository.markAsRetroactivelyFlagged(client, dupSignal.duplicateRequestId, dupSignal);
            }
          }
        }

        const consumedResult = await client.query(
          // Il testo OCR serve solo durante la lettura: una volta usata la sessione non si conserva
          "UPDATE receipt_ocr_sessions SET consumed_at = NOW(), raw_text = NULL WHERE id = $1 AND consumed_at IS NULL",
          [ocrSession.id],
        );
        if (consumedResult.rowCount !== 1) {
          throw Object.assign(new Error("OCR_SESSION_ALREADY_CONSUMED"), { code: "OCR_SESSION_ALREADY_CONSUMED" });
        }

        await client.query("COMMIT");
      } catch (txErr) {
        await client.query("ROLLBACK");
        if ((txErr as any)?.code === "55P03") {
          return reply.status(503).send({
            success: false,
            error: "Il locale sta ricevendo molte richieste. Riprova tra qualche secondo.",
            code: "SERVICE_UNAVAILABLE",
          });
        }
        if ((txErr as any)?.code === "23505" && (txErr as any)?.constraint === "uidx_receipt_ocr_identity") {
          return reply.status(409).send({
            success: false,
            error: "Questo scontrino risulta già utilizzato.",
            code: "DUPLICATE_RECEIPT_IDENTITY",
          });
        }
        if ((txErr as any)?.code === "OCR_SESSION_ALREADY_CONSUMED") {
          return reply.status(409).send({
            success: false,
            error: "Questa sessione OCR è già stata utilizzata.",
            code: "OCR_SESSION_ALREADY_CONSUMED",
          });
        }
        if ((txErr as any)?.code === "23505" && String((txErr as any)?.constraint).includes("receipt")) {
          return reply.status(409).send({ success: false, error: "Codice scontrino già registrato per oggi in questo bar.", code: "DUPLICATE_RECEIPT_CODE" });
        }
        throw txErr;
      } finally {
        releaseClient();
      }

      // ── Notify bar (only for yellow/pending — not for red or green) ──────────
      let notifChannel: string = "none";
      if (!isAutoCredit && !isRed) {
        const notifResult = await consumptionNotificationService.notifyBarOfNewRequest({
          barId: bar.id,
          barName: bar.name,
          barOwnerUserId: bar.user_id,
          requesterName: requester?.name || "Cliente",
          amount,
          pointsPreview,
          requestId: created.id,
        }).catch(() => ({ delivered: false, channel: "none" as const }));
        notifChannel = notifResult.channel;
      }

      // Shadow mode: receipt_events (append-only, fire-and-forget)
      (async () => {
        try {
          const { ulid: generateUlid } = await import("ulid");
          await databaseService.getPool().query(
            `INSERT INTO receipt_events (
              id, user_id, bar_id, consumption_request_id,
              distance_meters, amount, semaphore_status, signal_codes,
              ocr_used, notification_channel, created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,$9,CURRENT_TIMESTAMP)`,
            [
              generateUlid(),
              userId,
              bar.id,
              created.id,
              Math.round(distanceMeters),
              amount.toFixed(2),
              evaluation.status,
              evaluation.signals.map((s) => s.code),
              notifChannel,
            ],
          );
        } catch { /* non-critical */ }
      })();

      return reply.status(201).send({
        success: true,
        data: {
          id: created.id,
          status: created.status,
          semaphoreStatus: created.semaphore_status,
          signalFlags: Array.isArray(created.signal_flags) ? created.signal_flags : [],
          amount,
          pointsPreview,
          pointsForRequester: participantAllocations[0].pointsAllocated,
          participantCount: participantAllocations.length,
          receiptCode: receiptCodeBlock1 && receiptCodeBlock2 ? `${receiptCodeBlock1}-${receiptCodeBlock2}` : null,
          ocrSessionId: ocrSession?.id ?? null,
          imageUrl: ocrSession ? getSignedCloudinaryUrl(ocrSession.image_url ?? null) : null,
          requester: { id: userId, name: requester?.name || null, email: requester?.email || null },
          bar: { id: bar.id, name: bar.name, businessName: bar.merchant_name, piva: bar.iva, address: bar.address, logo: bar.logo },
          createdAt: created.created_at,
        },
      });
    } catch (error) {
      // Lock del locale occupato oltre lock_timeout (anche prima della transazione principale)
      // o pool esaurito: è temporaneo, il cliente deve riprovare, non è un errore interno
      if ((error as any)?.code === "55P03") {
        return reply.status(503).header("Retry-After", String(DB_BUSY_RETRY_AFTER_SECONDS)).send({
          success: false,
          error: "Il locale sta ricevendo molte richieste. Riprova tra qualche secondo.",
          code: "SERVICE_UNAVAILABLE",
        });
      }
      if (isDbPoolTimeout(error)) {
        return sendDbBusy(reply);
      }
      console.error("❌ Errore consumptionRequestController.ts:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "CONSUMPTION_REQUEST_ERROR" });
    }
  }

  async listPendingForBar(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      const bar = await resolveOwnedBarForRequest(request);
      if (!bar) {
        return reply.status(404).send({ success: false, error: "Bar non trovato", code: "BAR_NOT_FOUND" });
      }

      const requests = await consumptionRequestRepository.listPendingByBarId(bar.id);

      return reply.status(200).send({
        success: true,
        data: requests.map((row) => this.mapRequestResponse(row)),
      });
    } catch (error) {
      console.error("❌ Errore consumptionRequestController.ts:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "CONSUMPTION_REQUEST_LIST_ERROR" });
    }
  }

  async listCreditedForBar(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      const bar = await resolveOwnedBarForRequest(request);
      if (!bar) {
        return reply.status(404).send({ success: false, error: "Bar non trovato", code: "BAR_NOT_FOUND" });
      }

      // Da 1 a 90 giorni: oltre, l'intervallo non ha senso per l'elenco del locale
      const requestedDays = Math.trunc(Number((request.query as any)?.limitDays)) || 7;
      const limitDays = Math.min(Math.max(requestedDays, 1), 90);
      const requests = await consumptionRequestRepository.listCreditedByBarId(bar.id, limitDays);

      return reply.status(200).send({
        success: true,
        data: requests.map((row) => this.mapRequestResponse(row)),
      });
    } catch (error) {
      console.error("❌ Errore consumptionRequestController.ts:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "CONSUMPTION_REQUEST_LIST_ERROR" });
    }
  }

  async updateStatus(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      const { id } = (request.params as { id: string }) || {};
      const body = (request.body as {
        status?: string;
        rejectionReason?: string;
        correctedAmount?: number | string;
      } | undefined) || {};
      const normalizedStatus = String(body.status || "").toLowerCase();

      if (!id) {
        return reply.status(400).send({ success: false, error: "ID richiesta mancante", code: "MISSING_REQUEST_ID" });
      }

      if (!["approved", "rejected"].includes(normalizedStatus)) {
        return reply.status(400).send({
          success: false,
          error: "Stato non valido. Usa 'approved' o 'rejected'.",
          code: "INVALID_STATUS",
        });
      }

      // Parse optional corrected amount (barista override).
      // Number() e non parseFloat: "12abc" deve essere rifiutato, non letto come 12
      const correctedAmount = body.correctedAmount != null
        ? (typeof body.correctedAmount === "number" ? body.correctedAmount : Number(String(body.correctedAmount)))
        : null;

      if (correctedAmount !== null && (!Number.isFinite(correctedAmount) || correctedAmount <= 0)) {
        return reply.status(400).send({ success: false, error: "Importo corretto non valido", code: "INVALID_CORRECTED_AMOUNT" });
      }

      if (
        body.rejectionReason !== undefined && body.rejectionReason !== null
        && (typeof body.rejectionReason !== "string" || body.rejectionReason.length > MAX_REJECTION_REASON_LENGTH)
      ) {
        return reply.status(400).send({
          success: false,
          error: `Il motivo del rifiuto può contenere al massimo ${MAX_REJECTION_REASON_LENGTH} caratteri`,
          code: "INVALID_REJECTION_REASON",
        });
      }

      const bar = await resolveOwnedBarForRequest(request);
      if (!bar) {
        return reply.status(404).send({ success: false, error: "Bar non trovato", code: "BAR_NOT_FOUND" });
      }

      const updated = normalizedStatus === "approved"
        ? await consumptionRequestRepository.approvePendingRequest({
            requestId: id,
            barId: bar.id,
            processedByUserId: userId,
            barName: bar.name,
            barAddress: bar.address,
            barPiva: bar.iva,
            correctedAmount: correctedAmount ?? null,
            // Ruolo calcolato dal guard dei permessi a ogni richiesta (barPermissionGuard)
            allowAmountIncrease: request.barRole ? hasBarPermission(request.barRole, "points.credit_manual") : false,
          })
        : await consumptionRequestRepository.rejectPendingRequest({
            requestId: id,
            barId: bar.id,
            processedByUserId: userId,
            rejectionReason: body.rejectionReason,
          });

      return reply.status(200).send({
        success: true,
        data: this.mapRequestResponse(updated),
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Errore sconosciuto";

      if (errorMessage === "CONSUMPTION_REQUEST_NOT_FOUND") {
        return reply.status(404).send({ success: false, error: "Richiesta non trovata", code: errorMessage });
      }

      if (errorMessage === "CORRECTED_AMOUNT_TOO_HIGH") {
        return reply.status(400).send({ success: false, error: "L'importo corretto non può superare il doppio dell'importo originale", code: errorMessage });
      }

      if (errorMessage === "CORRECTED_AMOUNT_TOO_LOW") {
        return reply.status(400).send({ success: false, error: "L'importo è troppo basso per assegnare dei punti", code: errorMessage });
      }

      if (errorMessage === "CONSUMPTION_REQUEST_ALREADY_PROCESSED") {
        return reply.status(409).send({ success: false, error: "Richiesta già elaborata", code: errorMessage });
      }

      if (errorMessage === "SELF_APPROVAL_NOT_ALLOWED") {
        return reply.status(403).send({ success: false, error: "Non puoi elaborare una richiesta da cui ricevi punti", code: errorMessage });
      }

      if (errorMessage === "AMOUNT_INCREASE_NOT_ALLOWED") {
        return reply.status(403).send({ success: false, error: "Solo il titolare o il co-titolare possono aumentare l'importo", code: errorMessage });
      }

      if (errorMessage === "RECEIPT_PARTICIPANT_IS_BAR_STAFF") {
        return reply.status(409).send({ success: false, error: "Chi riceve i punti fa parte dello staff del locale: la richiesta non può essere approvata", code: errorMessage });
      }

      if (error instanceof DailyPointsCapError) {
        return reply.status(429).send({
          success: false,
          error: error.userMessage,
          code: error.code,
          data: { scope: error.violation.scope, remainingPoints: Math.max(0, error.violation.limit - error.violation.alreadyToday) },
        });
      }

      if ((error as any)?.code === "55P03") {
        return reply.status(503).send({ success: false, error: BAR_BUSY_MESSAGE, code: "SERVICE_UNAVAILABLE" });
      }

      console.error("❌ Errore aggiornamento richiesta consumo:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "CONSUMPTION_REQUEST_UPDATE_ERROR" });
    }
  }
  async manualCredit(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato", code: "UNAUTHORIZED" });
      }

      const bar = await resolveOwnedBarForRequest(request);
      if (!bar) {
        return reply.status(404).send({ success: false, error: "Bar non trovato", code: "BAR_NOT_FOUND" });
      }

      const body = (request.body as {
        userPublicId?: string;
        amount?: number | string;
        note?: string;
      } | undefined) || {};

      const { userPublicId } = body;
      const amount = parseManualCreditAmount(body.amount);
      const noteResult = parseManualCreditNote(body.note);

      if (!userPublicId || typeof userPublicId !== "string") {
        return reply.status(400).send({ success: false, error: "userPublicId obbligatorio", code: "MISSING_USER_PUBLIC_ID" });
      }
      if (amount === null) {
        return reply.status(400).send({
          success: false,
          error: "Importo non valido: usa un numero in euro con al massimo due decimali (es. 12,50)",
          code: "INVALID_AMOUNT",
        });
      }
      if (!noteResult.ok) {
        return reply.status(400).send({ success: false, error: "La nota può contenere al massimo 200 caratteri", code: "INVALID_NOTE" });
      }
      const note = noteResult.note;

      const targetUser = await userRepository.findByPublicId(userPublicId.trim().toUpperCase());
      if (!targetUser) {
        return reply.status(404).send({ success: false, error: "Utente non trovato", code: "USER_NOT_FOUND" });
      }
      // Nessun accredito manuale a sé stessi, al titolare o a un membro attivo del team
      if (targetUser.id === userId || targetUser.id === bar.user_id
        || await isBarStaff(databaseService.getPool(), bar.id, targetUser.id)) {
        return reply.status(400).send({ success: false, error: "Non puoi accreditare punti a te stesso o allo staff del bar", code: "SELF_CREDIT_NOT_ALLOWED" });
      }

      const [platformConfig, barCfgManual] = await Promise.all([
        platformConfigRepository.get(),
        barConfigRepository.getByBarId(bar.id),
      ]);
      const maxSingleAmount = barCfgManual.capEnabled
        ? Math.min(barCfgManual.capAmount, MANUAL_CREDIT_MAX_AMOUNT)
        : MANUAL_CREDIT_MAX_AMOUNT;
      if (amount > maxSingleAmount) {
        return reply.status(400).send({
          success: false,
          error: `Importo massimo per un singolo accredito manuale: ${maxSingleAmount.toFixed(2)} €`,
          code: "MANUAL_CREDIT_AMOUNT_TOO_HIGH",
        });
      }
      const pointsPreview = Math.round(amount * platformConfig.pointsPerEuro);
      if (pointsPreview < 1) {
        // Un importo che vale 0 punti creerebbe solo una riga "credited" vuota
        return reply.status(400).send({
          success: false,
          error: "Importo troppo basso: non corrisponde ad almeno 1 punto",
          code: "INVALID_AMOUNT",
        });
      }
      const signalReason = note ? `Credito manuale del barista: ${note}` : "Credito manuale del barista";

      const client = await databaseService.getPool().connect();
      let created: ConsumptionRequestDTO;
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`consumption:${targetUser.id}:${bar.id}`]);
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`consumption-bar:${bar.id}`]);

        // Doppio tap: un accredito manuale identico appena registrato viene rifiutato.
        // Il controllo è dopo i lock, quindi due richieste parallele non passano entrambe.
        const duplicate = await client.query(
          `SELECT 1
           FROM consumption_requests
           WHERE bar_id = $1
             AND requester_user_id = $2
             AND amount = $3
             AND status = 'credited'
             AND signal_flags @> '[{"code":"MANUAL_BAR_CREDIT"}]'::jsonb
             AND created_at > NOW() - make_interval(secs => $4)
           LIMIT 1`,
          [bar.id, targetUser.id, amount.toFixed(2), MANUAL_CREDIT_DUPLICATE_WINDOW_SECONDS],
        );
        if ((duplicate.rowCount ?? 0) > 0) {
          await client.query("ROLLBACK");
          return reply.status(409).send({
            success: false,
            error: "Accredito identico appena registrato per questo cliente. Se è voluto, riprova tra un minuto.",
            code: "DUPLICATE_MANUAL_CREDIT",
          });
        }

        const capViolation = await findDailyCapViolation(client, {
          barId: bar.id,
          allocations: [{ userId: targetUser.id, points: pointsPreview }],
          maxPointsPerUserPerDay: platformConfig.maxPointsPerUserPerDay,
          maxPointsPerBarPerDay: platformConfig.maxPointsPerBarPerDay,
        });
        if (capViolation) {
          await client.query("ROLLBACK");
          const capError = new DailyPointsCapError(capViolation);
          return reply.status(429).send({
            success: false,
            error: capError.userMessage,
            code: capError.code,
            data: { scope: capViolation.scope, remainingPoints: Math.max(0, capViolation.limit - capViolation.alreadyToday) },
          });
        }

        const insertResult = await client.query(
          `INSERT INTO consumption_requests (
              id, requester_user_id, bar_id, amount, points_preview, status,
              qr_code_value, requester_name_snapshot, requester_email_snapshot,
              semaphore_status, signal_flags, processed_by_user_id, updated_at
           )
           VALUES ($1,$2,$3,$4,$5,'credited',$6,$7,$8,'green',$9,$10,CURRENT_TIMESTAMP)
           RETURNING *`,
          [
            (await import("ulid")).ulid(),
            targetUser.id,
            bar.id,
            amount.toFixed(2),
            pointsPreview,
            `${QR_PREFIX}${bar.iva}`,
            targetUser.name || null,
            targetUser.email || null,
            JSON.stringify([{ code: "MANUAL_BAR_CREDIT", reason: signalReason }]),
            userId,
          ],
        );
        created = insertResult.rows[0];

        await (await import("../repositories/loyaltyCardRepository.js"))
          .loyaltyCardRepository.upsertCardInTransaction(client, targetUser.id, bar.id, pointsPreview);

        await client.query("COMMIT");
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => undefined);
        if ((txErr as any)?.code === "55P03") {
          return reply.status(503).send({ success: false, error: BAR_BUSY_MESSAGE, code: "SERVICE_UNAVAILABLE" });
        }
        throw txErr;
      } finally {
        client.release();
      }

      // Shadow mode: receipt_events fire-and-forget
      (async () => {
        try {
          const { ulid: generateUlid } = await import("ulid");
          await databaseService.getPool().query(
            `INSERT INTO receipt_events (
              id, user_id, bar_id, consumption_request_id,
              amount, semaphore_status, signal_codes, ocr_used, notification_channel, created_at
            ) VALUES ($1,$2,$3,$4,$5,'green','{"MANUAL_BAR_CREDIT"}',false,'none',CURRENT_TIMESTAMP)`,
            [generateUlid(), targetUser.id, bar.id, created.id, amount.toFixed(2)],
          );
        } catch { /* non-critical */ }
      })();

      return reply.status(201).send({
        success: true,
        data: {
          id: created.id,
          status: "credited",
          amount,
          pointsPreview,
          targetUser: { id: targetUser.id, name: targetUser.name, publicId: targetUser.public_id },
          bar: { id: bar.id, name: bar.name },
          createdAt: created.created_at,
        },
      });
    } catch (error) {
      console.error("❌ Errore consumptionRequestController.ts:", error);
      return reply.status(500).send({ success: false, error: "Errore interno del server", code: "MANUAL_CREDIT_ERROR" });
    }
  }
}

export const consumptionRequestController = new ConsumptionRequestController();