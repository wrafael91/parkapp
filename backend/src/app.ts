import express, { type Express } from "express";
import type { PrismaClient } from "./generated/prisma/client.js";
import { errorHandler, notFound } from "./middleware/errors.js";
import { requireAllowedOrigin } from "./middleware/origin.js";
import { createRateLimiter } from "./middleware/rate-limit.js";
import { createAuditRouter } from "./modules/audit/audit.routes.js";
import { createSessionRouter } from "./modules/accounts/session.routes.js";
import { createUsersRouter } from "./modules/accounts/users.routes.js";
import { createCapacityRouter } from "./modules/capacity/capacity.routes.js";
import { rejectPendingPasswordChange } from "./modules/accounts/pending-password-change.js";
import { createHealthRouter } from "./modules/health/health.routes.js";
import {
  createGracePeriodRouter,
  createPeriodCapRouter,
  createRatesRouter,
} from "./modules/rates/rates.routes.js";
import { createCollectionRouter } from "./modules/stays/collection.routes.js";
import { createStaysRouter } from "./modules/stays/stays.routes.js";

export interface AppOptions {
  allowedOrigin: string;
}

export function createApp(prisma: PrismaClient, options: AppOptions): Express {
  const app = express();
  app.disable("x-powered-by");
  // Trust X-Forwarded-For and X-Forwarded-Proto only from Nginx on the local
  // interface, so req.ip is the client's address (A-25, arquitectura 6.3).
  app.set("trust proxy", "loopback");
  // NFR-08, first of all: a rejected request reads no body and no database.
  // Each app has its own counters (the tests create one per test).
  app.use("/api", createRateLimiter({ limit: 100, windowMs: 60_000 }));
  // The stricter limit, shared by the two routes that check a password. A wrong
  // current password does not count for the lockout of NFR-03 (A-56).
  app.post(
    ["/api/sesion", "/api/sesion/contrasena"],
    createRateLimiter({ limit: 10, windowMs: 15 * 60_000 }),
  );
  app.use("/api", requireAllowedOrigin(options.allowedOrigin));
  // Only JSON is read (docs/modelo-amenazas.md, 7.3, item 9). 10 kB is enough
  // for any request of the app; Nginx stops anything over 64 kB first.
  app.use(express.json({ limit: "10kb" }));
  app.use("/api/salud", createHealthRouter(prisma));
  app.use("/api/sesion", createSessionRouter(prisma));
  // RI-16: everything below waits until an assigned password is changed.
  app.use("/api", rejectPendingPasswordChange(prisma));
  app.use("/api/estadias", createStaysRouter(prisma));
  app.use("/api/tarifas", createRatesRouter(prisma));
  app.use("/api/periodo-gracia", createGracePeriodRouter(prisma));
  app.use("/api/tope-periodo", createPeriodCapRouter(prisma));
  app.use("/api/cupos", createCapacityRouter(prisma));
  app.use("/api/usuarios", createUsersRouter(prisma));
  app.use("/api/recaudo", createCollectionRouter(prisma));
  app.use("/api/bitacora", createAuditRouter(prisma));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
