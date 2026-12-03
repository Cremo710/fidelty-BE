import { FastifyRequest, FastifyReply } from "fastify";
import { businessRequestRepository } from "../repositories/businessRequestRepository.js";
import { barRepository } from "../repositories/barRepository.js";
import { userRepository, EmailExistsError } from "../repositories/userRepository.js";
import { uploadDocument, uploadOptimizedImage, isDocumentFile, isFileSizeValid, isImageFile, getSignedCloudinaryUrl, checkImageContent } from "../utils/imageUpload.js";
import { databaseService } from "../services/databaseService.js";
import { emailService } from "../services/emailService.js";
import { getAuthService } from "../services/authService.js";
import { issueEmailVerification } from "./authController.js";
import { registerSchema } from "../validators/authValidator.js";
import { z } from "zod";
import { createOfferSchema } from "../validators/offerValidator.js";
import { setOpeningHoursSchema } from "../validators/openingHoursValidator.js";
import { isValidItalianVat } from "../utils/vat.js";
import { normalizeLink, type SocialPlatform } from "../utils/links.js";

interface GoogleGeocodeResponse {
  status: string;
  results: Array<{
    geometry: {
      location: {
        lat: number;
        lng: number;
      };
    };
  }>;
}

export class BusinessRequestController {
  private async geocodeAddress(address: string): Promise<{ latitude: number; longitude: number } | null> {
    try {
      const apiKey = process.env.GOOGLE_GEOCODE_API_KEY;
      if (!apiKey || !address) {
        return null;
      }

      const geocodeUrl = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${apiKey}`;
      const geoResp = await fetch(geocodeUrl);
      const geoJson = (await geoResp.json()) as GoogleGeocodeResponse;

      if (geoJson.status !== "OK" || !geoJson.results?.[0]) {
        return null;
      }

      return {
        latitude: Number(geoJson.results[0].geometry.location.lat),
        longitude: Number(geoJson.results[0].geometry.location.lng),
      };
    } catch (error) {
      console.warn("⚠️ Geocoding business request fallito:", error);
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers privati
  // ---------------------------------------------------------------------------

  /** Parsifica il body multipart e restituisce campi testuali + buffer file. */
  /**
   * Lunghezza massima dei campi testuali (gli stessi limiti del profilo bar dove esistono).
   * Un campo oltre il limite rifiuta la richiesta prima di qualsiasi elaborazione.
   */
  private static readonly FIELD_MAX_LENGTH: Record<string, number> = {
    accountName: 255,
    accountEmail: 255,
    accountPassword: 128,
    businessName: 255,
    barName: 255,
    address: 500,
    vatNumber: 20,
    contactEmail: 255,
    phone: 30,
    website: 500,
    instagram: 500,
    facebook: 500,
    tiktok: 500,
    cardColor: 20,
    cardUseCover: 10,
    latitude: 30,
    longitude: 30,
    hours: 20_000,
    openingHours: 20_000,
    offers: 100_000,
  };
  private static readonly DEFAULT_FIELD_MAX_LENGTH = 2_000;

  private findOversizedField(data: Record<string, string>): string | null {
    for (const [field, value] of Object.entries(data)) {
      const max = BusinessRequestController.FIELD_MAX_LENGTH[field] ?? BusinessRequestController.DEFAULT_FIELD_MAX_LENGTH;
      if (value.length > max) return field;
    }
    return null;
  }

  private async parseMultipart(request: FastifyRequest): Promise<{
    data: Record<string, string>;
    docBuffer: Buffer | null; docMimeType: string | null; docFileName: string | null;
    coverBuffer: Buffer | null; coverMimeType: string | null; coverFileName: string | null;
    logoBuffer: Buffer | null; logoMimeType: string | null; logoFileName: string | null;
    cardBackgroundBuffer: Buffer | null; cardBackgroundMimeType: string | null; cardBackgroundFileName: string | null;
  }> {
    const data: Record<string, string> = {};
    let docBuffer: Buffer | null = null, docMimeType: string | null = null, docFileName: string | null = null;
    let coverBuffer: Buffer | null = null, coverMimeType: string | null = null, coverFileName: string | null = null;
    let logoBuffer: Buffer | null = null, logoMimeType: string | null = null, logoFileName: string | null = null;
    let cardBackgroundBuffer: Buffer | null = null, cardBackgroundMimeType: string | null = null, cardBackgroundFileName: string | null = null;

    const parts = request.parts();
    for await (const part of parts) {
      if (part.type === "field") {
        data[part.fieldname] = (part.value as string).trim();
      } else if (part.type === "file") {
        const chunks: Buffer[] = [];
        for await (const chunk of part.file) {
          chunks.push(chunk as Buffer);
        }
        const buffer = Buffer.concat(chunks);
        if (part.fieldname === "document") {
          docBuffer = buffer; docMimeType = part.mimetype; docFileName = part.filename;
        } else if (part.fieldname === "coverImage") {
          coverBuffer = buffer; coverMimeType = part.mimetype; coverFileName = part.filename;
        } else if (part.fieldname === "logo") {
          logoBuffer = buffer; logoMimeType = part.mimetype; logoFileName = part.filename;
        } else if (part.fieldname === "cardBackgroundImage") {
          cardBackgroundBuffer = buffer; cardBackgroundMimeType = part.mimetype; cardBackgroundFileName = part.filename;
        }
      }
    }
    return { data, docBuffer, docMimeType, docFileName, coverBuffer, coverMimeType, coverFileName, logoBuffer, logoMimeType, logoFileName, cardBackgroundBuffer, cardBackgroundMimeType, cardBackgroundFileName };
  }

  /**
   * Valida i campi business, carica i file e persiste la business request.
   * Restituisce la riga creata oppure null se ha già inviato una risposta di errore.
   */
  private async persistBusinessRequest(
    reply: FastifyReply,
    data: Record<string, string>,
    files: {
      docBuffer: Buffer | null; docMimeType: string | null; docFileName: string | null;
      coverBuffer: Buffer | null; coverMimeType: string | null; coverFileName: string | null;
      logoBuffer: Buffer | null; logoMimeType: string | null; logoFileName: string | null;
      cardBackgroundBuffer: Buffer | null; cardBackgroundMimeType: string | null; cardBackgroundFileName: string | null;
    },
    userId: string,
  ): Promise<any | null> {
    const { docBuffer, docMimeType, docFileName, coverBuffer, coverMimeType, coverFileName,
      logoBuffer, logoMimeType, logoFileName, cardBackgroundBuffer, cardBackgroundMimeType, cardBackgroundFileName } = files;

    // Validazione campi obbligatori
    if (!data.businessName || !data.barName || !data.address || !data.vatNumber) {
      await reply.status(400).send({ success: false, error: "Ragione sociale, nome bar, indirizzo e P.IVA sono obbligatori" });
      return null;
    }

    const cleanVat = data.vatNumber.replace(/\s/g, "");
    if (!/^\d{11}$/.test(cleanVat)) {
      await reply.status(400).send({ success: false, error: "Partita IVA non valida (deve contenere 11 cifre)" });
      return null;
    }
    if (!isValidItalianVat(cleanVat)) {
      await reply.status(400).send({ success: false, error: "Partita IVA non valida (cifra di controllo errata)" });
      return null;
    }

    if (data.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.contactEmail)) {
      await reply.status(400).send({ success: false, error: "Email di contatto non valida" });
      return null;
    }

    if (data.phone && !/^[\d\s+\-()]{6,20}$/.test(data.phone)) {
      await reply.status(400).send({ success: false, error: "Numero di telefono non valido" });
      return null;
    }

    // Stesse regole del profilo bar: "www.miobar.it" e "@miobar" vengono completati
    const urlFields: Array<[string, string, SocialPlatform | undefined]> = [
      ["website", "Sito web", undefined],
      ["instagram", "Instagram", "instagram"],
      ["facebook", "Facebook", "facebook"],
      ["tiktok", "TikTok", "tiktok"],
    ];
    for (const [field, label, platform] of urlFields) {
      if (!data[field]) continue;
      const normalized = normalizeLink(data[field], platform);
      if (typeof normalized !== "string" || !/^https?:\/\/[^\s/?#]+\.[^\s/?#]+\S*$/i.test(normalized)) {
        await reply.status(400).send({ success: false, error: `${label}: inserisci un link valido, ad esempio https://www.miobar.it` });
        return null;
      }
      data[field] = normalized;
    }

    let offers: unknown[] = [];
    if (data.offers) {
      try {
        const parsed = JSON.parse(data.offers);
        if (!Array.isArray(parsed)) throw new Error("offers_must_be_array");
        offers = parsed;
      } catch {
        await reply.status(400).send({ success: false, error: "Formato offerte non valido" });
        return null;
      }

      const offersResult = z.array(createOfferSchema).max(50, "Troppe offerte").safeParse(offers);
      if (!offersResult.success) {
        await reply.status(400).send({ success: false, error: `Offerta non valida: ${offersResult.error.errors[0]?.message ?? "dati errati"}` });
        return null;
      }
      offers = offersResult.data;
    }

    let openingHours: unknown[] = [];
    if (data.openingHours) {
      try {
        const parsed = JSON.parse(data.openingHours);
        if (!Array.isArray(parsed)) throw new Error("opening_hours_must_be_array");
        openingHours = parsed;
      } catch {
        await reply.status(400).send({ success: false, error: "Formato orari non valido" });
        return null;
      }

      const hoursResult = setOpeningHoursSchema.safeParse({ hours: openingHours });
      if (!hoursResult.success) {
        await reply.status(400).send({ success: false, error: `Orari non validi: ${hoursResult.error.errors[0]?.message ?? "dati errati"}` });
        return null;
      }
      openingHours = hoursResult.data.hours;
    }

    const validateOptionalImage = (buffer: Buffer | null, mimeType: string | null, fieldLabel: string): string | null => {
      if (!buffer) return null;
      if (!mimeType || !isImageFile(mimeType)) return `${fieldLabel}: formato immagine non supportato. Usa PNG, JPEG o WebP.`;
      if (!isFileSizeValid(buffer.length, 5)) return `${fieldLabel}: file troppo grande (max 5MB)`;
      return null;
    };

    const imageValidationError =
      validateOptionalImage(coverBuffer, coverMimeType, "Cover") ||
      validateOptionalImage(logoBuffer, logoMimeType, "Logo") ||
      validateOptionalImage(cardBackgroundBuffer, cardBackgroundMimeType, "Sfondo card");

    if (imageValidationError) {
      await reply.status(400).send({ success: false, error: imageValidationError });
      return null;
    }

    for (const [buffer, fieldLabel] of [
      [coverBuffer, "Cover"],
      [logoBuffer, "Logo"],
      [cardBackgroundBuffer, "Sfondo card"],
    ] as const) {
      if (!buffer) continue;
      const contentError = await checkImageContent(buffer);
      if (contentError) {
        await reply.status(400).send({ success: false, error: `${fieldLabel}: ${contentError.error}`, code: contentError.code });
        return null;
      }
    }

    // Upload documento
    let documentUrl: string | null = null, documentPublicId: string | null = null;
    if (docBuffer && docMimeType && docFileName) {
      if (!isDocumentFile(docMimeType)) {
        await reply.status(400).send({ success: false, error: "Formato documento non supportato. Usa PNG, JPEG, WebP o PDF." });
        return null;
      }
      if (!isFileSizeValid(docBuffer.length, 10)) {
        await reply.status(400).send({ success: false, error: "Il documento è troppo grande (max 10MB)" });
        return null;
      }
      const uploadResult = await uploadDocument(docBuffer, docFileName, docMimeType);
      documentUrl = uploadResult.secure_url;
      documentPublicId = uploadResult.public_id;
    }

    let coverImageUrl: string | null = null, coverImagePublicId: string | null = null;
    if (coverBuffer && coverFileName) {
      const uploadResult = await uploadOptimizedImage(coverBuffer, coverFileName, "fidelty/business_requests/cover");
      coverImageUrl = uploadResult.secure_url;
      coverImagePublicId = uploadResult.public_id;
    }

    let logoUrl: string | null = null, logoPublicId: string | null = null;
    if (logoBuffer && logoFileName) {
      const uploadResult = await uploadOptimizedImage(logoBuffer, logoFileName, "fidelty/business_requests/logo");
      logoUrl = uploadResult.secure_url;
      logoPublicId = uploadResult.public_id;
    }

    let cardBackgroundImageUrl: string | null = null, cardBackgroundImagePublicId: string | null = null;
    if (cardBackgroundBuffer && cardBackgroundFileName) {
      const uploadResult = await uploadOptimizedImage(cardBackgroundBuffer, cardBackgroundFileName, "fidelty/business_requests/card_background");
      cardBackgroundImageUrl = uploadResult.secure_url;
      cardBackgroundImagePublicId = uploadResult.public_id;
    }

    let latitude: number | null = null, longitude: number | null = null;
    const geocoded = await this.geocodeAddress(data.address);
    if (geocoded) {
      latitude = geocoded.latitude;
      longitude = geocoded.longitude;
    } else {
      const feLat = Number(data.latitude);
      const feLng = Number(data.longitude);
      if (Number.isFinite(feLat) && Number.isFinite(feLng)) {
        latitude = feLat;
        longitude = feLng;
      }
    }

    return businessRequestRepository.create({
      userId,
      businessName: data.businessName,
      barName: data.barName,
      address: data.address,
      vatNumber: data.vatNumber,
      contactEmail: data.contactEmail || null,
      phone: data.phone || null,
      documentUrl, documentPublicId,
      coverImageUrl, coverImagePublicId,
      logoUrl, logoPublicId,
      instagram: data.instagram || null,
      facebook: data.facebook || null,
      tiktok: data.tiktok || null,
      website: data.website || null,
      cardBackgroundImageUrl, cardBackgroundImagePublicId,
      cardColor: data.cardColor || null,
      cardUseCover: data.cardUseCover === "true" || (data.cardUseCover as any) === true,
      offers,
      openingHours,
      latitude,
      longitude,
    });
  }

  // ---------------------------------------------------------------------------
  // Endpoint autenticato (app / dashboard)
  // ---------------------------------------------------------------------------

  /**
   * POST /api/business-requests
   * Crea una nuova richiesta di registrazione bar (utente già autenticato)
   */
  async create(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato" });
      }

      const hasPending = await businessRequestRepository.hasPendingRequest(userId);
      if (hasPending) {
        return reply.status(400).send({ success: false, error: "Hai già una richiesta in attesa di approvazione", code: "REQUEST_PENDING" });
      }

      const { data, ...files } = await this.parseMultipart(request);
      const oversizedField = this.findOversizedField(data);
      if (oversizedField) {
        return reply.status(400).send({ success: false, error: `Campo troppo lungo: ${oversizedField}`, code: "VALIDATION_ERROR" });
      }
      const businessRequest = await this.persistBusinessRequest(reply, data, files, userId);
      if (!businessRequest) return;

      return reply.status(201).send({ success: true, data: businessRequest });
    } catch (error: any) {
      console.error("❌ Errore creazione business request:", error);
      return reply.status(500).send({ success: false, error: "Errore durante la creazione della richiesta" });
    }
  }

  // ---------------------------------------------------------------------------
  // Endpoint pubblico (sito web)
  // ---------------------------------------------------------------------------

  /**
   * POST /api/business-requests/public
   * Crea un account proprietario (se nuovo) e una richiesta bar, senza autenticazione.
   */
  async createFromSite(request: FastifyRequest, reply: FastifyReply) {
    try {
      // 1. Parsifica l'intero body multipart (un'unica passata sul stream)
      const { data, ...files } = await this.parseMultipart(request);
      const oversizedField = this.findOversizedField(data);
      if (oversizedField) {
        return reply.status(400).send({ success: false, error: `Campo troppo lungo: ${oversizedField}`, code: "VALIDATION_ERROR" });
      }

      // 2. Valida i campi account
      const accountName = (data.accountName || "").trim();
      const accountEmail = (data.accountEmail || "").trim().toLowerCase();
      const accountPassword = data.accountPassword || "";

      if (!accountName) {
        return reply.status(400).send({ success: false, error: "Il nome del titolare è obbligatorio", code: "VALIDATION_ERROR" });
      }

      // Riusa lo stesso schema password di authValidator
      const passwordValidation = registerSchema.shape.password.safeParse(accountPassword);
      if (!passwordValidation.success) {
        return reply.status(400).send({
          success: false,
          error: passwordValidation.error.errors[0]?.message ?? "Password non valida",
          code: "VALIDATION_ERROR",
        });
      }

      const emailValidation = registerSchema.shape.email.safeParse(accountEmail);
      if (!emailValidation.success) {
        return reply.status(400).send({ success: false, error: "Email non valida", code: "VALIDATION_ERROR" });
      }

      // 3. Un'email già registrata non passa da qui. Prima questo ramo verificava la password
      //    (401 o 201 a seconda che fosse giusta): un endpoint pubblico usabile per provare
      //    password senza limiti per account. Il titolare entra nell'app e invia la richiesta da lì
      //    (POST /api/business-requests, autenticato).
      const exists = await userRepository.emailExists(accountEmail);
      if (exists) {
        return reply.status(409).send({
          success: false,
          error: "Esiste già un account Fidelty con questa email. Accedi all'app e invia la richiesta per il tuo locale dalla sezione dedicata.",
          code: "ACCOUNT_EXISTS_USE_APP",
        });
      }

      // 4. Pre-check P.IVA prima di creare l'account (l'approvazione lo ricontrolla comunque)
      if (data.vatNumber) {
        const pivaExists = await barRepository.findByPiva(data.vatNumber.replace(/\s/g, ""));
        if (pivaExists) {
          return reply.status(400).send({ success: false, error: "Esiste già un bar con questa Partita IVA" });
        }
      }

      // 5. Crea l'account e la richiesta. Se un passo fallisce si cancella l'account
      //    (business_requests ha ON DELETE CASCADE): niente account orfani né mai verificabili,
      //    che bloccherebbero l'email del titolare. Stesso comportamento di /register.
      const hashed = await getAuthService().hashPassword(accountPassword);
      const userId = await userRepository.createUser({ name: accountName, email: accountEmail, password: hashed });
      const rollbackAccount = async (reason: string, err?: unknown) => {
        console.error(`❌ createFromSite: ${reason}, rollback account ${userId}`, err ?? "");
        await userRepository.deleteUser(userId).catch((deleteErr) => {
          console.error("❌ createFromSite: rollback account non riuscito:", deleteErr);
        });
      };

      let businessRequest;
      try {
        businessRequest = await this.persistBusinessRequest(reply, data, files, userId);
      } catch (persistErr) {
        await rollbackAccount("creazione richiesta fallita", persistErr);
        throw persistErr;
      }
      if (!businessRequest) {
        // persistBusinessRequest ha già risposto con l'errore di validazione
        await rollbackAccount("richiesta non valida");
        return;
      }

      // 6. Email di verifica per ultima: errore d'invio → rollback di account e richiesta.
      //    `sent: false` (servizio email non configurato, es. in sviluppo) viene solo segnalato.
      let verificationEmailSent: boolean;
      try {
        const dispatch = await issueEmailVerification({ id: userId, email: accountEmail, name: accountName });
        verificationEmailSent = dispatch.sent;
      } catch (emailErr) {
        await rollbackAccount("invio email di verifica fallito", emailErr);
        return reply.status(502).send({
          success: false,
          error: "Impossibile inviare l'email di verifica. Riprova tra qualche minuto.",
          code: "EMAIL_VERIFICATION_SEND_FAILED",
        });
      }

      // 7. Risposta (campi invariati per compatibilità con il sito)
      return reply.status(201).send({
        success: true,
        data: businessRequest,
        accountCreated: true,
        accountAlreadyExists: false,
        verificationEmailSent,
      });
    } catch (error: any) {
      if (error instanceof EmailExistsError) {
        return reply.status(409).send({ success: false, error: "Email già registrata", code: "EMAIL_EXISTS" });
      }
      console.error("❌ Errore createFromSite:", error);
      return reply.status(500).send({ success: false, error: "Errore durante la creazione della richiesta" });
    }
  }

  // ---------------------------------------------------------------------------
  // Endpoint admin / lettura
  // ---------------------------------------------------------------------------

  private withSignedDocument<T extends { document_url?: string | null }>(row: T): T {
    return { ...row, document_url: getSignedCloudinaryUrl(row.document_url ?? null) };
  }

  /**
   * GET /api/business-requests/my
   * Recupera la richiesta dell'utente corrente
   */
  async getMyRequest(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato" });
      }

      const businessRequest = await businessRequestRepository.findByUserId(userId);

      return reply.send({
        success: true,
        data: businessRequest ? this.withSignedDocument(businessRequest) : businessRequest,
      });
    } catch (error: any) {
      console.error("❌ Errore recupero business request:", error);
      return reply.status(500).send({
        success: false,
        error: "Errore durante il recupero della richiesta",
      });
    }
  }

  /**
   * GET /api/business-requests
   * Lista tutte le richieste (admin)
   */
  async listAll(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato" });
      }

      const { status } = request.query as { status?: string };
      const requests = await businessRequestRepository.listAll(status);

      return reply.send({
        success: true,
        data: requests.map((item) => this.withSignedDocument(item)),
      });
    } catch (error: any) {
      console.error("❌ Errore lista business requests:", error);
      return reply.status(500).send({
        success: false,
        error: "Errore durante il recupero delle richieste",
      });
    }
  }

  /**
  * PATCH /api/business-requests/:id
  * Approva o rifiuta una richiesta (admin) e invia una mail con l'esito all'utente
   */
  async updateStatus(request: FastifyRequest, reply: FastifyReply) {
    try {
      const userId = (request as any).userId;
      if (!userId) {
        return reply.status(401).send({ success: false, error: "Non autenticato" });
      }

      const { id } = request.params as { id: string };
      const { status, rejectionReason } = request.body as {
        status: "approved" | "rejected" | "CONFIRMED" | "REFUSED";
        rejectionReason?: string;
      };

      if (!status || !["approved", "rejected", "CONFIRMED", "REFUSED"].includes(status)) {
        return reply.status(400).send({
          success: false,
          error: "Stato non valido. Usa 'approved'/'CONFIRMED' o 'rejected'/'REFUSED'.",
        });
      }

      const normalizedStatus = status === "approved"
        ? "CONFIRMED"
        : status === "rejected"
          ? "REFUSED"
          : status;

      if (normalizedStatus === "REFUSED" && !rejectionReason) {
        return reply.status(400).send({
          success: false,
          error: "Il motivo del rifiuto è obbligatorio",
        });
      }

      const existing = await businessRequestRepository.findById(id);
      if (!existing) {
        return reply.status(404).send({
          success: false,
          error: "Richiesta non trovata",
        });
      }

      if (existing.status !== "pending") {
        return reply.status(400).send({
          success: false,
          error: "Questa richiesta è già stata elaborata",
        });
      }

      const user = await userRepository.findById(existing.user_id);
      const recipientEmail = user?.email || null;
      const recipientName = user?.name || null;

      if (normalizedStatus === "CONFIRMED") {
        const pivaExists = await barRepository.findByPiva(existing.vat_number);
        if (pivaExists) {
          return reply.status(400).send({
            success: false,
            error: "Esiste già un bar con questa Partita IVA",
          });
        }

        const client = await databaseService.getPool().connect();
        let approved: Awaited<ReturnType<typeof businessRequestRepository.updateStatus>>;

        try {
          await client.query("BEGIN");

          let offers: Array<{
            title: string;
            description?: string | null;
            conditions?: string | null;
            pointsRequired: number;
            icon?: string | null;
            validFrom?: string | null;
            validUntil?: string | null;
            isActive?: boolean;
          }> = [];

          if (Array.isArray(existing.offers_json)) {
            offers = existing.offers_json as Array<{
              title: string;
              description?: string | null;
              conditions?: string | null;
              pointsRequired: number;
              icon?: string | null;
              validFrom?: string | null;
              validUntil?: string | null;
              isActive?: boolean;
            }>;
          }

          let openingHours: Array<{
            dayOfWeek: number;
            isClosed: boolean;
            timeRanges: Array<{ open: string; close: string }>;
          }> | null = null;

          if (Array.isArray(existing.opening_hours_json)) {
            openingHours = existing.opening_hours_json as Array<{
              dayOfWeek: number;
              isClosed: boolean;
              timeRanges: Array<{ open: string; close: string }>;
            }>;
          }

          await barRepository.createBarCompleteWithClient(client, {
            userId: existing.user_id,
            piva: existing.vat_number,
            merchantName: existing.business_name,
            name: existing.bar_name,
            address: existing.address,
            image: existing.cover_image_url,
            logo: existing.logo_url,
            contactEmail: existing.contact_email,
            phone: existing.phone,
            instagram: existing.instagram,
            facebook: existing.facebook,
            tiktok: existing.tiktok,
            website: existing.website,
            latitude: existing.latitude,
            longitude: existing.longitude,
            cardColor: existing.card_color,
            cardBackgroundImage: existing.card_use_cover
              ? (existing.cover_image_url || existing.card_background_image_url)
              : existing.card_background_image_url,
            cardUseCover: existing.card_use_cover,
            offers,
            openingHours,
          });

          approved = await businessRequestRepository.updateStatus(id, "approved", undefined, client);

          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw error;
        } finally {
          // Rilasciata prima dell'invio dell'email: un invio lento non tiene occupata una connessione
          client.release();
        }

        let emailResult = null;
        if (recipientEmail) {
          try {
            emailResult = await emailService.sendBusinessRequestDecisionEmail({
              recipientEmail,
              recipientName,
              barName: existing.bar_name,
              businessName: existing.business_name,
              status: "CONFIRMED",
            });
          } catch (emailError) {
            console.error("❌ Errore invio email approvazione business request:", emailError);
            emailResult = {
              sent: false,
              skippedReason: "send_failed",
              recipient: recipientEmail,
            };
          }
        }

        return reply.send({
          success: true,
          data: approved,
          email: emailResult,
        });
      }

      const updated = await businessRequestRepository.updateStatus(id, "rejected", rejectionReason);

      let emailResult = null;
      if (recipientEmail) {
        try {
          emailResult = await emailService.sendBusinessRequestDecisionEmail({
            recipientEmail,
            recipientName,
            barName: existing.bar_name,
            businessName: existing.business_name,
            status: "REFUSED",
            rejectionReason,
          });
        } catch (emailError) {
          console.error("❌ Errore invio email rifiuto business request:", emailError);
          emailResult = {
            sent: false,
            skippedReason: "send_failed",
            recipient: recipientEmail,
          };
        }
      }

      return reply.send({
        success: true,
        data: updated,
        email: emailResult,
      });
    } catch (error: any) {
      console.error("❌ Errore aggiornamento status business request:", error);
      return reply.status(500).send({
        success: false,
        error: "Errore durante l'aggiornamento della richiesta",
      });
    }
  }
}

export const businessRequestController = new BusinessRequestController();
