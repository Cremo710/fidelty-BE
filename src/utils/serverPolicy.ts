import type { FastifyRequest } from "fastify";

export type NodeEnv = "development" | "production" | "test";

/**
 * Ambiente di esecuzione. Senza NODE_ENV, o con un valore sconosciuto, vale produzione:
 * è il default sicuro, e tutti i controlli (server, database) devono usare la stessa regola.
 */
export function resolveNodeEnv(value: string | undefined): NodeEnv {
  return value === "development" || value === "test" ? value : "production";
}

/**
 * DATABASE_SSL=disable serve solo al Postgres locale (sviluppo e CI, senza certificato).
 * In produzione la connessione a Neon deve restare cifrata e verificata.
 */
export function isDatabaseSslDisableAllowed(nodeEnv: NodeEnv = resolveNodeEnv(process.env.NODE_ENV)): boolean {
  return nodeEnv !== "production";
}

/**
 * Origini CORS ammesse fuori dallo sviluppo: solo quelle di CORS_ALLOWED_ORIGINS.
 * In sviluppo il server accetta già qualsiasi origine, quindi localhost non va aggiunto qui:
 * in produzione permetterebbe a una pagina servita da localhost di chiamare le API.
 */
export function getAllowedCorsOrigins(configured: string | undefined): RegExp[] {
  return (configured || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => new RegExp(`^${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
}

/**
 * Percorso da scrivere nei log: lo schema della rotta (es. /api/bars/:id), mai la query string,
 * che può contenere coordinate, indirizzi o public_id.
 */
export function routeForLog(request: Pick<FastifyRequest, "url"> & { routeOptions?: { url?: string } }): string {
  return request.routeOptions?.url || request.url.split("?")[0];
}
