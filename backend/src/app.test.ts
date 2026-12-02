import type { Express } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import type { PrismaClient } from "./generated/prisma/client.js";

// These requests are rejected or answered before any database access.
const unusedPrisma = {} as PrismaClient;
const ORIGIN = "https://rolopark.com";
const IP = "198.51.100.30";

describe("createApp", () => {
  it("checks the Origin of requests to /api that may change data", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = createApp(unusedPrisma, { allowedOrigin: "https://rolopark.com" });

    const response = await request(app).post("/api/salud");

    expect(response.status).toBe(403);
    expect(response.body.error.codigo).toBe("ORIGEN_NO_PERMITIDO");
  });

  it.each([
    ["get", "/api/no-existe"],
    ["post", "/api/salud"],
  ] as const)("answers a %s to %s with 404 NO_ENCONTRADO in JSON", async (method, path) => {
    const app = createApp(unusedPrisma, { allowedOrigin: ORIGIN });

    const response = await request(app)[method](path).set("Origin", ORIGIN);

    expect(response.status).toBe(404);
    expect(response.body.error.codigo).toBe("NO_ENCONTRADO");
  });

  it("answers malformed JSON with 400 ENTRADA_INVALIDA", async () => {
    const app = createApp(unusedPrisma, { allowedOrigin: ORIGIN });

    const response = await request(app)
      .post("/api/no-existe")
      .set("Origin", ORIGIN)
      .set("Content-Type", "application/json")
      .send("{");

    expect(response.status).toBe(400);
    expect(response.body.error.codigo).toBe("ENTRADA_INVALIDA");
  });

  it("rejects a body over 10 kB with 400 ENTRADA_INVALIDA", async () => {
    const app = createApp(unusedPrisma, { allowedOrigin: ORIGIN });

    const response = await request(app)
      .post("/api/no-existe")
      .set("Origin", ORIGIN)
      .send({ relleno: "x".repeat(11 * 1024) });

    expect(response.status).toBe(400);
    expect(response.body.error.codigo).toBe("ENTRADA_INVALIDA");
  });
});

describe("createApp rate limits (NFR-08)", () => {
  // Without a session cookie, POST /api/sesion/contrasena answers 401 inside
  // the transaction, before it uses the database.
  const noDatabase = {
    $transaction: (run: (db: object) => Promise<unknown>) => run({}),
  } as unknown as PrismaClient;

  function from(app: Express, method: "get" | "post" | "delete", path: string) {
    return request(app)[method](path).set("Origin", ORIGIN).set("X-Forwarded-For", IP);
  }

  it("answers request 101 in a minute from one IP with 429, before the Origin check", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = createApp(unusedPrisma, { allowedOrigin: ORIGIN });
    const withoutOrigin = () => request(app).post("/api/salud").set("X-Forwarded-For", IP);

    for (let i = 0; i < 100; i++) {
      expect((await withoutOrigin()).status).toBe(403);
    }
    const response = await withoutOrigin();

    expect(response.status).toBe(429);
    expect(response.body.error.codigo).toBe("DEMASIADAS_PETICIONES");
    expect(Number(response.get("Retry-After"))).toBeGreaterThan(50);
    expect(Number(response.get("Retry-After"))).toBeLessThanOrEqual(60);
  });

  it("allows 10 sign-ins and password changes in 15 minutes per IP, shared, and then 429", async () => {
    const app = createApp(noDatabase, { allowedOrigin: ORIGIN });

    for (let i = 0; i < 5; i++) {
      expect((await from(app, "post", "/api/sesion").send({})).status).toBe(400);
      expect((await from(app, "post", "/api/sesion/contrasena").send({})).status).toBe(401);
    }
    const signIn = await from(app, "post", "/api/sesion").send({});
    const change = await from(app, "post", "/api/sesion/contrasena").send({});

    expect(signIn.status).toBe(429);
    expect(signIn.body.error.codigo).toBe("DEMASIADAS_PETICIONES");
    expect(Number(signIn.get("Retry-After"))).toBeGreaterThan(890);
    expect(Number(signIn.get("Retry-After"))).toBeLessThanOrEqual(900);
    expect(change.status).toBe(429);
  });

  it("does not count the session check or the sign-out for the stricter limit", async () => {
    const app = createApp(noDatabase, { allowedOrigin: ORIGIN });

    for (let i = 0; i < 6; i++) {
      expect((await from(app, "get", "/api/sesion")).status).toBe(401);
      expect((await from(app, "delete", "/api/sesion")).status).toBe(204);
    }

    expect((await from(app, "post", "/api/sesion").send({})).status).toBe(400);
  });
});
