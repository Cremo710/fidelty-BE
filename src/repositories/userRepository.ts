import { databaseService } from "../services/databaseService.js";
import { ulid } from "ulid";
import type { PoolClient } from "pg";
import { generateUniquePublicId, PUBLIC_ID_MAX_ATTEMPTS } from "../utils/publicId.js";
import { summarizeBody } from "../utils/socialAuthDiagnostics.js";
import { hashRefreshToken } from "../utils/refreshTokenPolicy.js";

/** Email già registrata con maiuscole/minuscole diverse (indice unico su lower(email), migrazione 024). */
function isEmailCaseCollision(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; constraint?: unknown };
  return candidate.code === "23505" && candidate.constraint === "uidx_utenti_email_lower";
}

function isPublicIdCollision(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; constraint?: unknown };
  return (
    candidate.code === "23505" &&
    typeof candidate.constraint === "string" &&
    candidate.constraint.includes("public_id")
  );
}

export interface UserDTO {
  id: string;
  public_id: string;
  name: string;
  email: string;
  password: string;
  profile_image: string | null;
  is_email_verified: boolean;
  email_verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface RankingEntry {
  userId: string;
  publicId: string;
  name: string;
  profileImage: string | null;
  points: number;
  position: number;
}

export interface UserBarRankingEntry {
  barId: string;
  barName: string;
  points: number;
  position: number;
  participantsCount: number;
}

/**
 * Repository pattern per l'accesso ai dati degli utenti
 * Astrae la logica di interazione con il database
 */
export class EmailExistsError extends Error {
  readonly code = "EMAIL_EXISTS";
  constructor() {
    super("Email già registrata");
  }
}

export class UserRepository {
  /**
   * Salva un nuovo utente nel database
   * @param user - Dati dell'utente {name, email, password}
   * @returns ID dell'utente creato
   */
  async createUser(user: {
    name: string;
    email: string;
    password: string;
  }): Promise<string> {
    const client = await databaseService.getPool().connect();

    try {
      await client.query("BEGIN");

      const id = ulid();
      const created = await this.createUserInTransaction(client, {
        ...user,
        id,
      });
      if (!created) {
        await client.query("ROLLBACK");
        throw new EmailExistsError();
      }

      await client.query("COMMIT");
      console.log(`✅ Utente creato con ID: ${created.id}`);
      return created.id;
    } catch (error) {
      if (!(error instanceof EmailExistsError)) {
        await client.query("ROLLBACK").catch(() => undefined);
        console.error("❌ Errore durante la creazione dell'utente:", error);
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async createUserInTransaction(
    client: PoolClient,
    user: {
      id: string;
      name: string;
      email: string;
      password: string;
      emailVerified?: boolean;
      logInfo?: (fields: Record<string, unknown>) => void;
    },
  ): Promise<{ id: string; public_id: string; name: string; email: string } | null> {
    for (let attempt = 0; attempt < PUBLIC_ID_MAX_ATTEMPTS; attempt++) {
      const publicId = await generateUniquePublicId(client);
      user.logInfo?.({
        event: "social_auth_user_create_values",
        table: "utenti",
        fields: summarizeBody({
          id: user.id,
          public_id: publicId,
          name: user.name,
          email: user.email,
          password: user.password,
          is_email_verified: user.emailVerified ?? false,
        }),
      });
      await client.query("SAVEPOINT create_user_public_id");

      try {
        const result = await client.query<{
          id: string;
          public_id: string;
          name: string;
          email: string;
        }>(
          `INSERT INTO utenti
             (id, public_id, name, email, password, is_email_verified, email_verified_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
           ON CONFLICT (email) DO NOTHING
           RETURNING id, public_id, name, email`,
          [
            user.id,
            publicId,
            user.name,
            user.email,
            user.password,
            user.emailVerified ?? false,
            user.emailVerified ? new Date() : null,
          ],
        );
        await client.query("RELEASE SAVEPOINT create_user_public_id");
        return result.rows[0] ?? null;
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT create_user_public_id");
        await client.query("RELEASE SAVEPOINT create_user_public_id");
        if (isPublicIdCollision(error)) continue;
        if (isEmailCaseCollision(error)) return null;
        throw error;
      }
    }

    throw new Error(
      `Impossibile creare un utente con public_id unico dopo ${PUBLIC_ID_MAX_ATTEMPTS} tentativi`,
    );
  }

  /**
   * Recupera un utente per email
   * @param email - Email dell'utente
   * @returns Dati dell'utente oppure null
   */
  async findByEmail(email: string): Promise<UserDTO | null> {
    try {
      // Con dati storici possono esistere due righe che differiscono solo per le maiuscole:
      // si sceglie in modo stabile quella scritta esattamente così, poi la più vecchia.
      const query = `SELECT * FROM utenti WHERE LOWER(email) = LOWER($1)
        ORDER BY (email = $1) DESC, created_at ASC, id ASC
        LIMIT 1`;
      const result = await databaseService.getPool().query(query, [email]);
      return result.rows[0] || null;
    } catch (error) {
      console.error("❌ Errore durante il recupero dell'utente per email:", error);
      throw error;
    }
  }

  /**
   * Recupera un utente per ID
   * @param id - ID dell'utente
   * @returns Dati dell'utente oppure null
   */
  async findById(id: string): Promise<UserDTO | null> {
    try {
      const query = "SELECT * FROM utenti WHERE id = $1";
      const result = await databaseService.getPool().query(query, [id]);
      return result.rows[0] || null;
    } catch (error) {
      console.error("❌ Errore durante il recupero dell'utente per ID:", error);
      throw error;
    }
  }

  /**
   * Verifica se un'email è già registrata
   * @param email - Email da verificare
   * @returns true se l'email esiste, false altrimenti
   */
  async emailExists(email: string): Promise<boolean> {
    try {
      const query = "SELECT 1 FROM utenti WHERE LOWER(email) = LOWER($1) LIMIT 1";
      const result = await databaseService.getPool().query(query, [email]);
      return result.rows.length > 0;
    } catch (error) {
      console.error("❌ Errore durante la verifica dell'email:", error);
      throw error;
    }
  }

  /**
   * Aggiorna i dati di un utente
   * @param id - ID dell'utente
   * @param updates - Campi da aggiornare
   * @returns true se l'aggiornamento è stato effettuato
   */
  async updateUser(id: string, updates: Partial<UserDTO>): Promise<boolean> {
    const client = await databaseService.getPool().connect();

    try {
      await client.query("BEGIN");

      const fields: string[] = [];
      const values: any[] = [];
      let paramCount = 1;

      if (updates.name) {
        fields.push(`name = $${paramCount++}`);
        values.push(updates.name);
      }
      if (updates.email) {
        fields.push(`email = $${paramCount++}`);
        values.push(updates.email);
      }
      if (updates.password) {
        fields.push(`password = $${paramCount++}`);
        values.push(updates.password);
      }
      if (updates.profile_image !== undefined) {
        fields.push(`profile_image = $${paramCount++}`);
        values.push(updates.profile_image);
      }
      if (updates.is_email_verified !== undefined) {
        fields.push(`is_email_verified = $${paramCount++}`);
        values.push(updates.is_email_verified);
      }
      if (updates.email_verified_at !== undefined) {
        fields.push(`email_verified_at = $${paramCount++}`);
        values.push(updates.email_verified_at);
      }

      if (fields.length === 0) {
        await client.query("COMMIT");
        return true;
      }

      fields.push(`updated_at = CURRENT_TIMESTAMP`);
      values.push(id);

      const query = `UPDATE utenti SET ${fields.join(", ")} WHERE id = $${paramCount} RETURNING id`;
      const result = await client.query(query, values);

      await client.query("COMMIT");
      return result.rows.length > 0;
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("❌ Errore durante l'aggiornamento dell'utente:", error);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Elimina un utente
   * @param id - ID dell'utente
   * @returns true se l'eliminazione è stata effettuata
   */
  async deleteUser(id: string): Promise<boolean> {
    try {
      const query = "DELETE FROM utenti WHERE id = $1 RETURNING id";
      const result = await databaseService.getPool().query(query, [id]);
      return result.rows.length > 0;
    } catch (error) {
      console.error("❌ Errore durante l'eliminazione dell'utente:", error);
      throw error;
    }
  }

  /**
   * Salva un refresh token nel database (solo il suo hash).
   * Senza familyId apre una nuova famiglia: un login = una famiglia, che la rotazione prosegue.
   */
  async saveRefreshToken(
    userId: string,
    token: string,
    expiresAt: Date,
    options: { familyId?: string; client?: PoolClient } = {}
  ): Promise<void> {
    const query = `
      INSERT INTO refresh_tokens (user_id, token_hash, family_id, expires_at, revoked)
      VALUES ($1, $2, $3, $4, false)
    `;

    try {
      const db = options.client ?? databaseService.getPool();
      await db.query(query, [userId, hashRefreshToken(token), options.familyId ?? ulid(), expiresAt]);
      console.log(`✅ Refresh token salvato per utente: ${userId}`);
    } catch (error) {
      console.error("Errore nel salvataggio del refresh token:", error);
      throw error;
    }
  }

  /**
   * Recupera un refresh token per hash, bloccandone la riga fino a fine transazione
   */
  async findRefreshTokenForUpdate(client: PoolClient, token: string): Promise<{
    id: number;
    user_id: string;
    family_id: string;
    revoked: boolean;
    rotated_at: Date | null;
  } | null> {
    const result = await client.query(
      `SELECT id, user_id, family_id, revoked, rotated_at
       FROM refresh_tokens
       WHERE token_hash = $1
       FOR UPDATE`,
      [hashRefreshToken(token)],
    );
    return result.rows[0] || null;
  }

  /**
   * Revoca tutta la famiglia del refresh token indicato (logout o riuso sospetto)
   */
  async revokeRefreshTokenFamily(token: string, client?: PoolClient): Promise<void> {
    const query = `
      UPDATE refresh_tokens
      SET revoked = true
      WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)
        AND revoked = false
    `;

    try {
      await (client ?? databaseService.getPool()).query(query, [hashRefreshToken(token)]);
      console.log("✅ Famiglia di refresh token revocata");
    } catch (error) {
      console.error("Errore nella revoca del refresh token:", error);
      throw error;
    }
  }

  /**
   * Revoca tutti i refresh token di un utente (logout da tutti i dispositivi)
   */
  async revokeAllUserTokens(userId: string): Promise<void> {
    const query = `
      UPDATE refresh_tokens
      SET revoked = true
      WHERE user_id = $1 AND revoked = false
    `;

    try {
      await databaseService.getPool().query(query, [userId]);
      console.log(`✅ Tutti i refresh token revocati per utente: ${userId}`);
    } catch (error) {
      console.error("Errore nella revoca dei refresh token:", error);
      throw error;
    }
  }

  /**
   * Salva un codice di verifica email. Con `pending` il codice porta con sé la password (e il nome)
   * della registrazione che l'ha generato: diventano attivi solo alla conferma di QUEL codice.
   * I codici precedenti restano validi fino alla scadenza: ognuno è legato alla propria password,
   * quindi una nuova registrazione della stessa email non può più "rubare" la conferma altrui.
   */
  async storeEmailVerificationToken(
    userId: string,
    tokenHash: string,
    expiresAt: Date,
    pending: { passwordHash: string; name: string | null } | null = null,
  ): Promise<void> {
    try {
      await databaseService.getPool().query(
        `
          INSERT INTO email_verification_tokens (user_id, token_hash, expires_at, pending_password_hash, pending_name)
          VALUES ($1, $2, $3, $4, $5)
        `,
        [userId, tokenHash, expiresAt, pending?.passwordHash ?? null, pending?.name ?? null],
      );
    } catch (error) {
      console.error("Errore nel salvataggio del token di verifica email:", error);
      throw error;
    }
  }

  /**
   * Riserva un tentativo di verifica PRIMA di confrontare il codice, con un solo UPDATE atomico:
   * `attempts = attempts + 1 ... WHERE attempts < 5`. Così le richieste parallele non possono
   * superare i 5 tentativi (con "leggi, confronta, poi incrementa" ognuna vedeva lo stesso contatore).
   *
   * Il tentativo si conta su tutti i codici ancora attivi dell'utente (non si sa quale stia
   * indovinando chi sbaglia), ma solo se hanno ancora tentativi: i codici esauriti non tornano utilizzabili.
   * - `available: false` → nessun codice attivo con tentativi residui (esauriti, scaduti o già usati);
   * - `token` valorizzato → il codice presentato è tra quelli attivi (con la password in attesa, se c'è);
   * - `token: null` → codice sbagliato, ma il tentativo è stato contato.
   */
  async reserveEmailVerificationAttempt(userId: string, tokenHash: string): Promise<{
    available: boolean;
    token: { pending_password_hash: string | null; pending_name: string | null } | null;
  }> {
    const result = await databaseService.getPool().query<{
      token_hash: string;
      pending_password_hash: string | null;
      pending_name: string | null;
      created_at: Date;
    }>(
      `
        UPDATE email_verification_tokens
        SET attempts = attempts + 1
        WHERE user_id = $1
          AND consumed_at IS NULL
          AND expires_at > CURRENT_TIMESTAMP
          AND attempts < 5
        RETURNING token_hash, pending_password_hash, pending_name, created_at
      `,
      [userId],
    );
    if (result.rows.length === 0) {
      return { available: false, token: null };
    }
    // Più codici attivi con lo stesso hash sono quasi impossibili; in caso, vale il più recente
    const match = result.rows
      .filter((row) => row.token_hash === tokenHash)
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0];
    return {
      available: true,
      token: match ? { pending_password_hash: match.pending_password_hash, pending_name: match.pending_name } : null,
    };
  }

  async consumeEmailVerificationToken(userId: string, tokenHash: string): Promise<string | null> {
    // `attempts <= 5`: il tentativo corrente è già stato riservato (reserveEmailVerificationAttempt),
    // quindi sul quinto tentativo il contatore vale 5 e il codice giusto deve poter passare.
    const query = `
      UPDATE email_verification_tokens
      SET consumed_at = CURRENT_TIMESTAMP
      WHERE user_id = $1
        AND token_hash = $2
        AND consumed_at IS NULL
        AND expires_at > CURRENT_TIMESTAMP
        AND attempts <= 5
      RETURNING user_id
    `;

    try {
      const result = await databaseService.getPool().query(query, [userId, tokenHash]);
      return result.rows[0]?.user_id || null;
    } catch (error) {
      console.error("Errore nel consumo del token di verifica email:", error);
      throw error;
    }
  }

  async invalidateEmailVerificationTokens(userId: string): Promise<void> {
    try {
      await databaseService.getPool().query(
        `
          UPDATE email_verification_tokens
          SET consumed_at = CURRENT_TIMESTAMP
          WHERE user_id = $1 AND consumed_at IS NULL
        `,
        [userId],
      );
    } catch (error) {
      console.error("Errore nell'invalidazione dei token email:", error);
      throw error;
    }
  }

  async storePasswordResetToken(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    const client = await databaseService.getPool().connect();

    try {
      await client.query("BEGIN");
      await client.query(
        `
          UPDATE password_reset_tokens
          SET consumed_at = CURRENT_TIMESTAMP
          WHERE user_id = $1 AND consumed_at IS NULL
        `,
        [userId],
      );
      await client.query(
        `
          INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
          VALUES ($1, $2, $3)
        `,
        [userId, tokenHash, expiresAt],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Errore nel salvataggio del token reset password:", error);
      throw error;
    } finally {
      client.release();
    }
  }

  async consumePasswordResetToken(tokenHash: string): Promise<string | null> {
    const query = `
      UPDATE password_reset_tokens
      SET consumed_at = CURRENT_TIMESTAMP
      WHERE token_hash = $1
        AND consumed_at IS NULL
        AND expires_at > CURRENT_TIMESTAMP
      RETURNING user_id
    `;

    try {
      const result = await databaseService.getPool().query(query, [tokenHash]);
      return result.rows[0]?.user_id || null;
    } catch (error) {
      console.error("Errore nel consumo del token reset password:", error);
      throw error;
    }
  }

  async invalidatePasswordResetTokens(userId: string): Promise<void> {
    try {
      await databaseService.getPool().query(
        `
          UPDATE password_reset_tokens
          SET consumed_at = CURRENT_TIMESTAMP
          WHERE user_id = $1 AND consumed_at IS NULL
        `,
        [userId],
      );
    } catch (error) {
      console.error("Errore nell'invalidazione dei token reset password:", error);
      throw error;
    }
  }

  /**
   * Cerca un utente per public_id (es. FU-AB12C)
   * @param publicId - Il codice pubblico dell'utente
   * @returns Dati dell'utente oppure null
   */
  async findByPublicId(publicId: string): Promise<UserDTO | null> {
    try {
      const query = "SELECT * FROM utenti WHERE public_id = $1";
      const result = await databaseService.getPool().query(query, [publicId.toUpperCase()]);
      return result.rows[0] || null;
    } catch (error) {
      console.error("❌ Errore durante il recupero dell'utente per public_id:", error);
      throw error;
    }
  }

  async getGlobalRanking(currentUserId: string, limit = 10): Promise<{
    topEntries: RankingEntry[];
    currentUserEntry: RankingEntry | null;
    participantsCount: number;
  }> {
    const [topEntriesResult, currentUserResult, participantsResult] = await Promise.all([
      databaseService.getPool().query(
        `
          WITH ranked AS (
            SELECT
              u.id AS "userId",
              u.public_id AS "publicId",
              u.name,
              u.profile_image AS "profileImage",
              COALESCE(SUM(lc.points), 0)::int AS points,
              ROW_NUMBER() OVER (
                ORDER BY COALESCE(SUM(lc.points), 0) DESC, u.name ASC, u.id ASC
              )::int AS position
            FROM utenti u
            JOIN loyalty_cards lc ON lc.user_id = u.id
            GROUP BY u.id, u.public_id, u.name, u.profile_image
          )
          SELECT *
          FROM ranked
          ORDER BY position ASC
          LIMIT $1
        `,
        [limit],
      ),
      databaseService.getPool().query(
        `
          WITH ranked AS (
            SELECT
              u.id AS "userId",
              u.public_id AS "publicId",
              u.name,
              u.profile_image AS "profileImage",
              COALESCE(SUM(lc.points), 0)::int AS points,
              ROW_NUMBER() OVER (
                ORDER BY COALESCE(SUM(lc.points), 0) DESC, u.name ASC, u.id ASC
              )::int AS position
            FROM utenti u
            JOIN loyalty_cards lc ON lc.user_id = u.id
            GROUP BY u.id, u.public_id, u.name, u.profile_image
          )
          SELECT *
          FROM ranked
          WHERE "userId" = $1
          LIMIT 1
        `,
        [currentUserId],
      ),
      databaseService.getPool().query(
        `
          SELECT COUNT(DISTINCT user_id)::int AS total
          FROM loyalty_cards
        `,
      ),
    ]);

    return {
      topEntries: topEntriesResult.rows.map((row) => ({
        ...row,
        points: Number(row.points) || 0,
        position: Number(row.position) || 0,
      })),
      currentUserEntry: currentUserResult.rows[0]
        ? {
            ...currentUserResult.rows[0],
            points: Number(currentUserResult.rows[0].points) || 0,
            position: Number(currentUserResult.rows[0].position) || 0,
          }
        : null,
      participantsCount: Number(participantsResult.rows[0]?.total) || 0,
    };
  }

  async getUserBarRankings(userId: string): Promise<UserBarRankingEntry[]> {
      const result = await databaseService.getPool().query(
        `
          WITH ranked AS (
            SELECT
              lc.bar_id AS "barId",
              b.name AS "barName",
              lc.user_id AS "userId",
              lc.points::int AS points,
              ROW_NUMBER() OVER (
                PARTITION BY lc.bar_id
                ORDER BY lc.points DESC, b.name ASC, lc.user_id ASC
              )::int AS position,
              COUNT(*) OVER (PARTITION BY lc.bar_id)::int AS "participantsCount"
            FROM loyalty_cards lc
            JOIN bars b ON b.id = lc.bar_id
          )
          SELECT "barId", "barName", points, position, "participantsCount"
          FROM ranked
          WHERE "userId" = $1
          ORDER BY position ASC, points DESC, "barName" ASC
        `,
        [userId],
      );

      return result.rows.map((row) => ({
        ...row,
        points: Number(row.points) || 0,
        position: Number(row.position) || 0,
        participantsCount: Number(row.participantsCount) || 0,
      }));
    }

  /**
   * Backfill: genera public_id per tutti gli utenti che non ne hanno uno.
   * Idempotente e sicuro da eseguire ad ogni avvio del server.
   */
  async backfillPublicIds(): Promise<number> {
    const client = await databaseService.getPool().connect();

    try {
      await client.query("BEGIN");

      const result = await client.query(
        "SELECT id FROM utenti WHERE public_id IS NULL ORDER BY created_at"
      );

      if (result.rows.length === 0) {
        await client.query("COMMIT");
        return 0;
      }

      let updated = 0;
      for (const row of result.rows) {
        const publicId = await generateUniquePublicId(client);
        await client.query(
          "UPDATE utenti SET public_id = $1 WHERE id = $2",
          [publicId, row.id]
        );
        updated++;
      }

      await client.query("COMMIT");
      console.log(`✅ Backfill public_id completato: ${updated} utenti aggiornati`);
      return updated;
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("❌ Errore durante il backfill dei public_id:", error);
      throw error;
    } finally {
      client.release();
    }
  }
}

// Istanza singleton del repository
export const userRepository = new UserRepository();
