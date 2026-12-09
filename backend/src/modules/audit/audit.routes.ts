import { Router } from "express";
import { z } from "zod";
import { bogotaDay, isCalendarDay } from "../../domain/bogota-day.js";
import type { AuditAction, AuditEvent, PrismaClient, User } from "../../generated/prisma/client.js";
import { sendError } from "../../middleware/errors.js";
import { authorizeAdministrator } from "../accounts/authorize.js";

// A day in Bogotá, as AAAA-MM-DD (ADR 0008, update of November 15).
const calendarDay = z.string().refine(isCalendarDay);

// FR-19: the days of the events in Bogotá, both included and in order, with no
// maximum length, since the 500 events bound the answer. Strict: a filter the
// log does not have, or one given twice, is a 400. The days are compared as
// text, so an invalid one never reaches bogotaDay.
const logQuery = z
  .strictObject({ desde: calendarDay, hasta: calendarDay })
  .refine(({ desde, hasta }) => desde <= hasta);

// The most recent events of a query (FR-19), like the history (NFR-14).
const LOG_LIMIT = 500;

// The actions as the database stores them (docs/modelo-datos.md, 4.1), which
// is how the answer gives them.
const AUDIT_ACTIONS = {
  LOGIN_SUCCEEDED: "INICIO_SESION_EXITOSO",
  LOGIN_FAILED: "INICIO_SESION_FALLIDO",
  ACCESS_DENIED: "ACCESO_DENEGADO",
  ENTRY_REGISTERED: "INGRESO_REGISTRADO",
  ENTRY_REJECTED_ACTIVE_PLATE: "INGRESO_RECHAZADO_PLACA_ACTIVA",
  EXIT_REGISTERED: "SALIDA_REGISTRADA",
  STAY_VOIDED: "ESTADIA_ANULADA",
  STAY_CORRECTED: "ESTADIA_CORREGIDA",
  RATE_CHANGED: "TARIFA_CAMBIADA",
  GRACE_PERIOD_CHANGED: "PERIODO_GRACIA_CAMBIADO",
  PERIOD_CAP_CHANGED: "TOPE_PERIODO_CAMBIADO",
  CAPACITY_CHANGED: "CUPO_CAMBIADO",
  ENTRY_REJECTED_NO_CAPACITY: "INGRESO_RECHAZADO_SIN_CUPO",
  ACCOUNT_CREATED: "CUENTA_CREADA",
  ACCOUNT_DEACTIVATED: "CUENTA_DESACTIVADA",
  ACCOUNT_REACTIVATED: "CUENTA_REACTIVADA",
  PASSWORD_RESET: "CONTRASENA_RESTABLECIDA",
  PASSWORD_CHANGED: "CONTRASENA_CAMBIADA",
} as const satisfies Record<AuditAction, string>;

// ADR 0008: an event in Spanish. The id is text, since a BIGINT does not fit in
// a JSON number. The account that acted goes with its name, without its email;
// the detail goes as stored, and it never holds passwords or tokens (RI-14).
function toEvento(event: AuditEvent & { user: Pick<User, "id" | "name"> | null }) {
  return {
    id: event.id.toString(),
    accion: AUDIT_ACTIONS[event.action],
    ocurridoEn: event.occurredAt.toISOString(),
    usuario: event.user === null ? null : { id: event.user.id, nombre: event.user.name },
    ip: event.ip,
    entidad: event.entity,
    entidadId: event.entityId,
    detalle: event.detail,
  };
}

// The Origin check does not apply to a GET (app.ts). The request runs in one
// transaction, and the response goes out after it commits, so a 403 is logged.
// NFR-12: the log is read-only, so this router has no route that changes or
// deletes an event.
export function createAuditRouter(prisma: PrismaClient): Router {
  const router = Router();

  // FR-19 and US-14: only an administrator reads the log (requirements, section
  // 1.2). The query itself is not logged (data model 4.1, discarded events).
  router.get("/", async (req, res) => {
    const query = logQuery.safeParse(req.query);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      if (!query.success) return { kind: "invalid" } as const;
      const { desde, hasta } = query.data;
      // One more than the limit, to know whether there are more.
      const events = await db.auditEvent.findMany({
        where: { occurredAt: { gte: bogotaDay(desde).gte, lt: bogotaDay(hasta).lt } },
        orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
        take: LOG_LIMIT + 1,
        include: { user: { select: { id: true, name: true } } },
      });
      return { kind: "listed", events } as const;
    });

    switch (outcome.kind) {
      case "unauthenticated":
        sendError(res, 401, "NO_AUTENTICADO", "No hay una sesión activa.");
        return;
      case "denied":
        sendError(res, 403, "ACCESO_DENEGADO", "No tienes permiso para esta acción.");
        return;
      case "invalid":
        sendError(res, 400, "ENTRADA_INVALIDA", "Los datos enviados no son válidos.");
        return;
      case "listed":
        res.status(200).json({
          eventos: outcome.events.slice(0, LOG_LIMIT).map(toEvento),
          hayMas: outcome.events.length > LOG_LIMIT,
        });
    }
  });

  return router;
}
