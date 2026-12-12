import type { FastifyReply, FastifyRequest } from "fastify";

type ErrorWithStatus = Error & { statusCode?: number; code?: string };

/**
 * True per gli errori "del server": status >= 500 oppure nessuno status (eccezione non gestita,
 * che Fastify tratterebbe come 500). Gli errori 4xx (validazione, payload troppo grande, ecc.)
 * hanno un messaggio pensato per il client e restano gestiti dall'handler predefinito.
 */
export function isServerError(error: ErrorWithStatus): boolean {
  return error.statusCode === undefined || error.statusCode >= 500;
}

/**
 * Risposta generica per gli errori del server: il messaggio originale (che può contenere
 * dettagli di query SQL, percorsi, nomi di tabelle) non arriva al client ma resta nei log.
 */
export function sendInternalError(error: ErrorWithStatus, request: FastifyRequest, reply: FastifyReply) {
  request.log.error({ err: error, event: "unhandled_server_error" }, "Errore interno non gestito");
  const statusCode = error.statusCode !== undefined && error.statusCode >= 500 ? error.statusCode : 500;
  return reply.status(statusCode).send({
    success: false,
    error: "Errore interno del server",
    code: "INTERNAL_ERROR",
  });
}
