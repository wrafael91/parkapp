import { Router } from "express";
import { z } from "zod";
import { bogotaDay, isCalendarDay } from "../../domain/bogota-day.js";
import type {
  AuditAction,
  AuditEvent,
  Prisma,
  PrismaClient,
  User,
} from "../../generated/prisma/client.js";
import { sendError } from "../../middleware/errors.js";
import { authorizeAdministrator } from "../accounts/authorize.js";

// A day in Bogotá, as AAAA-MM-DD (ADR 0008, update of November 15).
const calendarDay = z.string().refine(isCalendarDay);

// The id of an account, like recordId in stays.routes.ts: a positive integer,
// without leading zeros, that fits in the INTEGER column. Anything else is a
// 400, not a database error.
const recordId = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/)
  .transform(Number)
  .refine((id) => id <= 2_147_483_647);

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

// From the name in the database to the name in the code, for the filter.
const ACTION_CODES = Object.fromEntries(
  Object.entries(AUDIT_ACTIONS).map(([code, name]) => [name, code]),
) as Record<(typeof AUDIT_ACTIONS)[AuditAction], AuditAction>;

// FR-19: the days of the events in Bogotá, both included and in order, with no
// maximum length, since the 500 events bound the answer; one action as the
// database stores it; and the account that acted (usuario_id), not the one an
// event is about. Strict: a filter the log does not have, or one given twice,
// is a 400. The days are compared as text, so an invalid one never reaches
// bogotaDay.
const logQuery = z
  .strictObject({
    desde: calendarDay,
    hasta: calendarDay,
    accion: z.enum(AUDIT_ACTIONS).optional(),
    usuario: recordId.optional(),
  })
  .refine(({ desde, hasta }) => desde <= hasta);

// The most recent events of a query (FR-19), like the history (NFR-14).
const LOG_LIMIT = 500;

type LoggedEvent = AuditEvent & { user: Pick<User, "id" | "name"> | null };

// The record each event is about, in words: the plate of a stay, or the code of
// a bicycle, which goes in the same column (BR-20), and the name of an account.
// Any other record has only its table and its id. Two queries for the whole
// page, by id; a record is never deleted (RI-13).
async function referencesOf(db: Prisma.TransactionClient, events: LoggedEvent[]) {
  const idsOf = (entity: string) => [
    ...new Set(
      events.flatMap((event) =>
        event.entity === entity && event.entityId !== null ? [event.entityId] : [],
      ),
    ),
  ];
  const stays = await db.stay.findMany({
    where: { id: { in: idsOf("estadia") } },
    select: { id: true, plate: true },
  });
  const users = await db.user.findMany({
    where: { id: { in: idsOf("usuario") } },
    select: { id: true, name: true },
  });
  const plates = new Map(stays.map((stay) => [stay.id, stay.plate]));
  const names = new Map(users.map((user) => [user.id, user.name]));
  return (event: LoggedEvent) => {
    if (event.entityId === null) return null;
    if (event.entity === "estadia") return plates.get(event.entityId) ?? null;
    if (event.entity === "usuario") return names.get(event.entityId) ?? null;
    return null;
  };
}

// ADR 0008: an event in Spanish. The id is text, since a BIGINT does not fit in
// a JSON number. The account that acted goes with its name, without its email;
// the detail goes as stored, and it never holds passwords or tokens (RI-14).
function toEvento(event: LoggedEvent, referencia: string | null) {
  return {
    id: event.id.toString(),
    accion: AUDIT_ACTIONS[event.action],
    ocurridoEn: event.occurredAt.toISOString(),
    usuario: event.user === null ? null : { id: event.user.id, nombre: event.user.name },
    ip: event.ip,
    entidad: event.entity,
    entidadId: event.entityId,
    referencia,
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
      const { desde, hasta, accion, usuario } = query.data;
      // One more than the limit, to know whether there are more. An action uses
      // the index that starts with it, and an account the index of usuario_id
      // (docs/modelo-datos.md, 4.4).
      const events = await db.auditEvent.findMany({
        where: {
          occurredAt: { gte: bogotaDay(desde).gte, lt: bogotaDay(hasta).lt },
          action: accion === undefined ? undefined : ACTION_CODES[accion],
          userId: usuario,
        },
        orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
        take: LOG_LIMIT + 1,
        include: { user: { select: { id: true, name: true } } },
      });
      const page = events.slice(0, LOG_LIMIT);
      const referenceOf = await referencesOf(db, page);
      return {
        kind: "listed",
        eventos: page.map((event) => toEvento(event, referenceOf(event))),
        hayMas: events.length > LOG_LIMIT,
      } as const;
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
        res.status(200).json({ eventos: outcome.eventos, hayMas: outcome.hayMas });
    }
  });

  return router;
}
