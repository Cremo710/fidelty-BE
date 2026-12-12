import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { isServerError, sendInternalError } from "../utils/errorResponse.js";

// Stessa struttura dell'error handler di src/index.ts (senza la parte sul 429 e sul pool)
async function buildApp() {
  const app = Fastify();
  app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, request, reply) => {
    if (isServerError(error)) {
      return sendInternalError(error, request, reply);
    }
    throw error;
  });
  app.get("/boom", async () => {
    throw new Error('relation "utenti" does not exist: SELECT * FROM utenti WHERE password = ...');
  });
  app.get("/boom-503", async () => {
    throw Object.assign(new Error("dettaglio interno"), { statusCode: 503 });
  });
  app.post("/valida", {
    schema: { body: { type: "object", required: ["name"], properties: { name: { type: "string" } } } },
  }, async () => ({ success: true }));
  app.get("/non-trovato", async (_request, reply) => reply.status(404).send({ success: false, code: "NOT_FOUND" }));
  return app;
}

describe("error handler globale per gli errori 5xx", () => {
  it("un errore non gestito risponde con un messaggio generico e non espone l'errore originale", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ success: false, error: "Errore interno del server", code: "INTERNAL_ERROR" });
    expect(res.body).not.toContain("utenti");
    await app.close();
  });

  it("un errore con status 5xx mantiene lo status ma non il messaggio", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/boom-503" });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("INTERNAL_ERROR");
    expect(res.body).not.toContain("dettaglio interno");
    await app.close();
  });

  it("gli errori 4xx restano quelli di Fastify (messaggio di validazione incluso)", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/valida", payload: {} });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("name");
    expect(res.json().code).not.toBe("INTERNAL_ERROR");
    await app.close();
  });

  it("le risposte 404 inviate dal controller non passano dall'handler", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/non-trovato" });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("NOT_FOUND");
    await app.close();
  });
});
