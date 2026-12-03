import { describe, expect, it } from "vitest";
import Fastify, { type FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { getAllowedCorsOrigins, isDatabaseSslDisableAllowed, resolveNodeEnv, routeForLog } from "../utils/serverPolicy.js";

describe("resolveNodeEnv e DATABASE_SSL", () => {
  it("senza NODE_ENV o con un valore sconosciuto vale produzione", () => {
    expect(resolveNodeEnv(undefined)).toBe("production");
    expect(resolveNodeEnv("")).toBe("production");
    expect(resolveNodeEnv("staging")).toBe("production");
    expect(resolveNodeEnv("development")).toBe("development");
    expect(resolveNodeEnv("test")).toBe("test");
  });

  it("DATABASE_SSL=disable non è ammesso senza NODE_ENV (prima passava il controllo)", () => {
    expect(isDatabaseSslDisableAllowed(resolveNodeEnv(undefined))).toBe(false);
    expect(isDatabaseSslDisableAllowed("production")).toBe(false);
    expect(isDatabaseSslDisableAllowed("development")).toBe(true);
    expect(isDatabaseSslDisableAllowed("test")).toBe(true);
  });
});

describe("getAllowedCorsOrigins", () => {
  const allowed = (origins: RegExp[], origin: string) => origins.some((re) => re.test(origin));

  it("fuori dallo sviluppo localhost non è più ammesso", () => {
    const origins = getAllowedCorsOrigins("https://fidelty.it");
    expect(allowed(origins, "http://localhost:3000")).toBe(false);
    expect(allowed(origins, "http://127.0.0.1:8081")).toBe(false);
  });

  it("ammette solo le origini configurate, esatte", () => {
    const origins = getAllowedCorsOrigins(" https://fidelty.it , https://www.fidelty.it ");
    expect(allowed(origins, "https://fidelty.it")).toBe(true);
    expect(allowed(origins, "https://www.fidelty.it")).toBe(true);
    expect(allowed(origins, "https://fidelty.it.evil.com")).toBe(false);
    expect(allowed(origins, "https://fideltyXit")).toBe(false);
    expect(getAllowedCorsOrigins(undefined)).toEqual([]);
  });
});

describe("routeForLog", () => {
  it("usa lo schema della rotta e non la query string", () => {
    expect(routeForLog({ url: "/api/bars/01ABC?lat=45.46&lon=9.19", routeOptions: { url: "/api/bars/:id" } })).toBe("/api/bars/:id");
  });

  it("per una rotta inesistente scrive il percorso senza query string", () => {
    expect(routeForLog({ url: "/api/inesistente?address=Via%20Roma%201", routeOptions: {} })).toBe("/api/inesistente");
  });
});

describe("limite per utente su una rotta autenticata (come /api/friends/add e /api/bar/offers)", () => {
  async function buildApp() {
    const app = Fastify();
    await app.register(rateLimit, { global: true, max: 1000, timeWindow: "1 minute" });
    // Come in index.ts: il limite usa l'utente impostato da authenticateToken (hook onRequest della rotta)
    const userRateKey = (request: FastifyRequest) => (request.userId ? `user:${request.userId}` : `ip:${request.ip}`);
    const fakeAuth = async (request: FastifyRequest) => {
      request.userId = String(request.headers["x-user"]);
    };
    app.post("/friends/add", {
      onRequest: [fakeAuth],
      config: { rateLimit: { max: 3, timeWindow: "1 hour", keyGenerator: userRateKey } },
    }, async () => ({ success: true }));
    return app;
  }

  it("blocca l'utente oltre la soglia, ma non gli altri utenti dallo stesso IP", async () => {
    const app = await buildApp();
    const send = (user: string) => app.inject({ method: "POST", url: "/friends/add", headers: { "x-user": user }, remoteAddress: "10.0.0.1" });

    for (let i = 0; i < 3; i++) expect((await send("A")).statusCode).toBe(200);
    expect((await send("A")).statusCode).toBe(429);
    expect((await send("B")).statusCode).toBe(200);
    await app.close();
  });
});
