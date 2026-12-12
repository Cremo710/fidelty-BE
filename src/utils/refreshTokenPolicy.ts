import { createHash } from "crypto";

/** I refresh token non vengono salvati in chiaro: nel database c'è solo lo SHA-256. */
export function hashRefreshToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Finestra in cui un token appena ruotato viene ancora accettato: copre la risposta di
 * refresh persa per un problema di rete, dopo la quale il client riprova con il token vecchio.
 * 10 minuti: un'app in background o senza rete può ripresentare il token ben oltre il minuto.
 */
export const REFRESH_ROTATION_GRACE_MS = 10 * 60 * 1000;

/**
 * Durata massima di una sessione (famiglia di refresh token nata da un login), anche se l'app
 * la rinnova ogni giorno: un token rubato non può essere tenuto in vita per sempre.
 * Allo scadere l'app torna al login.
 */
export const REFRESH_FAMILY_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

export interface StoredRefreshToken {
  revoked: boolean;
  rotated_at: Date | string | null;
}

export type RefreshDecision =
  | { action: "accept" }
  | { action: "reject"; code: "REVOKED_REFRESH_TOKEN" }
  | { action: "reject_and_revoke_family"; code: "REFRESH_TOKEN_REUSED" }
  | { action: "expire_family"; code: "REFRESH_SESSION_EXPIRED" };

/**
 * Decide cosa fare di un refresh token presentato dal client.
 * - token attivo → accept
 * - token già ruotato, entro la finestra di tolleranza e con la famiglia ancora attiva → accept
 * - token già ruotato fuori finestra → riuso: probabile furto, si revoca l'intera famiglia
 * - token revocato da logout o da revoca globale → reject
 * - sessione iniziata da più di REFRESH_FAMILY_MAX_AGE_MS → expire_family (si torna al login)
 */
export function decideRefresh(
  stored: StoredRefreshToken,
  options: {
    now: number;
    familyHasActiveToken: boolean;
    graceMs?: number;
    /** Creazione del primo token della famiglia (il login). */
    familyStartedAt?: Date | string | null;
    familyMaxAgeMs?: number;
  },
): RefreshDecision {
  if (stored.revoked && stored.rotated_at == null) {
    return { action: "reject", code: "REVOKED_REFRESH_TOKEN" };
  }
  if (options.familyStartedAt != null) {
    const startedAt = new Date(options.familyStartedAt).getTime();
    const maxAgeMs = options.familyMaxAgeMs ?? REFRESH_FAMILY_MAX_AGE_MS;
    if (Number.isFinite(startedAt) && options.now - startedAt > maxAgeMs) {
      return { action: "expire_family", code: "REFRESH_SESSION_EXPIRED" };
    }
  }
  if (!stored.revoked) {
    return { action: "accept" };
  }
  // Qui il token è stato ruotato (rotated_at valorizzato)
  if (stored.rotated_at == null) {
    return { action: "reject", code: "REVOKED_REFRESH_TOKEN" };
  }
  const rotatedAt = new Date(stored.rotated_at).getTime();
  const graceMs = options.graceMs ?? REFRESH_ROTATION_GRACE_MS;
  if (options.familyHasActiveToken && options.now - rotatedAt <= graceMs) {
    return { action: "accept" };
  }
  return { action: "reject_and_revoke_family", code: "REFRESH_TOKEN_REUSED" };
}
