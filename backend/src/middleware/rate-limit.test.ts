import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createRateLimiter } from "./rate-limit.js";

const MINUTE = 60_000;
const CLIENT = "198.51.100.20";
const OTHER_CLIENT = "198.51.100.21";

// A clock the test moves by hand, so the window does not depend on real time.
function createTestApp(limit: number, windowMs: number) {
  let now = Date.parse("2026-12-02T15:00:00Z");
  const limiter = createRateLimiter({ limit, windowMs, now: () => now });
  const app = express();
  // As in app.ts: req.ip is the address Nginx sends in X-Forwarded-For.
  app.set("trust proxy", "loopback");
  app.use(limiter);
  app.all("/test", (_req, res) => {
    res.status(204).end();
  });
  return {
    limiter,
    advance: (ms: number) => {
      now += ms;
    },
    send: (ip: string = CLIENT) => request(app).get("/test").set("X-Forwarded-For", ip),
  };
}

describe("createRateLimiter (NFR-08)", () => {
  it("lets the limit through and answers the next request with 429 DEMASIADAS_PETICIONES", async () => {
    const { send } = createTestApp(3, MINUTE);

    for (let i = 0; i < 3; i++) {
      expect((await send()).status).toBe(204);
    }
    const response = await send();

    expect(response.status).toBe(429);
    expect(response.body).toEqual({
      error: {
        codigo: "DEMASIADAS_PETICIONES",
        mensaje: "Demasiadas peticiones. Espera unos minutos e intenta de nuevo.",
      },
    });
  });

  it("counts each IP apart", async () => {
    const { send } = createTestApp(2, MINUTE);
    await send();
    await send();

    expect((await send()).status).toBe(429);
    expect((await send(OTHER_CLIENT)).status).toBe(204);
  });

  it("uses a sliding window: a request leaves the count when the window passes", async () => {
    const { advance, send } = createTestApp(2, MINUTE);
    await send();
    advance(30_000);
    await send();

    advance(MINUTE - 30_000 - 1);
    expect((await send()).status).toBe(429);
    // The first request is now a minute old; the second one still counts.
    advance(1);
    expect((await send()).status).toBe(204);
    expect((await send()).status).toBe(429);
  });

  it("sends Retry-After with the seconds until the oldest request leaves, rounded up", async () => {
    const { advance, send } = createTestApp(2, MINUTE);
    await send();
    advance(10_000);
    await send();

    advance(10_500);
    expect((await send()).get("Retry-After")).toBe("40");
    advance(39_000);
    expect((await send()).get("Retry-After")).toBe("1");
  });

  it("does not count rejected requests, so insisting does not extend the wait", async () => {
    const { advance, send } = createTestApp(1, MINUTE);
    await send();
    advance(MINUTE - 1);
    expect((await send()).status).toBe(429);

    advance(1);
    expect((await send()).status).toBe(204);
  });

  it("forgets the IPs without requests in the last window", async () => {
    const { advance, limiter, send } = createTestApp(5, MINUTE);
    await send();
    await send(OTHER_CLIENT);
    expect(limiter.trackedClients()).toBe(2);

    advance(MINUTE);
    await send(OTHER_CLIENT);

    expect(limiter.trackedClients()).toBe(1);
  });
});
