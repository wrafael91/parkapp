import { Router } from "express";
import { z } from "zod";
import { bogotaDay, isCalendarDay } from "../../domain/bogota-day.js";
import type {
  PeriodCap,
  PrismaClient,
  Rate,
  Receipt,
  Stay,
  StayStatus,
  VehicleType,
} from "../../generated/prisma/client.js";
import { sendError } from "../../middleware/errors.js";
import { recordAccessDenied } from "../accounts/access-denied.js";
import { authorizeAdministrator } from "../accounts/authorize.js";
import { readSessionToken } from "../accounts/session-cookie.js";
import { authenticate } from "../accounts/session.service.js";
import { correctStay } from "./correction.service.js";
import { correctExit } from "./exit-correction.service.js";
import { registerEntry } from "./entry.service.js";
import { registerExit } from "./exit.service.js";
import { voidStay } from "./void.service.js";

// The @map values of schema.prisma (ADR 0008, decision 4).
const VEHICLE_TYPES = {
  CARRO: "CAR",
  MOTO: "MOTORCYCLE",
  BICICLETA: "BICYCLE",
} as const satisfies Record<string, VehicleType>;
const VEHICLE_TYPE_NAMES = {
  CAR: "CARRO",
  MOTORCYCLE: "MOTO",
  BICYCLE: "BICICLETA",
} as const satisfies Record<VehicleType, string>;
const STAY_STATUS_NAMES = {
  ACTIVE: "ACTIVA",
  CLOSED: "CERRADA",
  VOIDED: "ANULADA",
} as const satisfies Record<StayStatus, string>;

// ADR 0008: the contract is in Spanish, and this module translates it. Unknown
// fields are dropped, horaIngreso included: the server sets the time (BR-16). The
// plate is checked by registerEntry: required for a car or a motorcycle, and
// ignored for a bicycle, which gets a code (BR-20).
const entryBody = z.object({
  placa: z.string().min(1).max(20).optional(),
  tipoVehiculo: z.enum(["CARRO", "MOTO", "BICICLETA"]),
  color: z.string().trim().min(1).max(30),
  marca: z.string().trim().max(40).nullish(),
});

// FR-21: the corrected data and the reason (BR-12). Strict, unlike the entry: a
// correction that sends horaIngreso is trying to change a time the server
// registered, and is rejected (BR-16). As in the entry, correctStay checks the
// plate, which a bicycle does not need: it keeps its code (BR-20).
const correctionBody = z.strictObject({
  placa: z.string().min(1).max(20).optional(),
  tipoVehiculo: z.enum(["CARRO", "MOTO", "BICICLETA"]),
  color: z.string().trim().min(1).max(30),
  marca: z.string().trim().max(40).nullish(),
  motivo: z.string().trim().min(1).max(200),
  // The state the administrator saw (FR-21): ACTIVA when left out, as the
  // operation screen sends it.
  estado: z.enum(["ACTIVA", "CERRADA"]).optional(),
});

// FR-15: the reason (BR-12) and the state History showed the administrator, so
// the void stops if the stay changed since. Strict, like the correction: the
// server sets the new state, the time and the user (BR-16).
const voidBody = z.strictObject({
  motivo: z.string().trim().min(1).max(200),
  estado: z.enum(["ACTIVA", "CERRADA"]),
});

// FR-22: the stay of the vehicle that really left and the reason (BR-12). Strict:
// the exit time is the one the server registered (BR-16). It cannot be the stay
// the exit was registered to, which the route checks against the id.
const exitCorrectionBody = z.strictObject({
  estadiaSalida: z.number().int().positive().max(2_147_483_647),
  motivo: z.string().trim().min(1).max(200),
});

const SEEN_STATES = { ACTIVA: "ACTIVE", CERRADA: "CLOSED" } as const;

// The id of a stay or an account: a positive integer, without leading zeros,
// that fits in the INTEGER column. Anything else is a 400, not a database error.
const recordId = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/)
  .transform(Number)
  .refine((id) => id <= 2_147_483_647);

// The states of the history filter (FR-18), in Spanish as the answer gives them.
const STAY_STATUSES = {
  ACTIVA: "ACTIVE",
  CERRADA: "CLOSED",
  ANULADA: "VOIDED",
} as const satisfies Record<string, StayStatus>;

// The vehicles inside (FR-10): estado=ACTIVA and nothing else.
const activeQuery = z.strictObject({ estado: z.literal("ACTIVA") });

// A day in Bogotá, as AAAA-MM-DD (ADR 0008, update of November 15).
const calendarDay = z.string().refine(isCalendarDay);

// FR-08 without the format check, so part of a plate can be searched (FR-11):
// uppercase, without spaces or hyphens, and then 1 to 6 letters or digits.
const plateSearch = z
  .string()
  .transform((plate) => plate.toUpperCase().replace(/[\s-]/g, ""))
  .pipe(z.string().regex(/^[A-Z0-9]{1,6}$/));

// The entry days of a history search, in Bogotá (FR-18): fecha is one day, and
// desde and hasta are a range with both days included and no maximum length,
// since the 500 results bound the answer (NFR-14). null when the query mixes
// fecha with the range, gives only one end of it or puts the ends out of order;
// undefined when it has no days. The days in AAAA-MM-DD order as text.
function entryDays(query: { fecha?: string; desde?: string; hasta?: string }) {
  const { fecha, desde, hasta } = query;
  if (fecha !== undefined) {
    return desde === undefined && hasta === undefined ? { desde: fecha, hasta: fecha } : null;
  }
  if (desde === undefined && hasta === undefined) return undefined;
  if (desde === undefined || hasta === undefined || desde > hasta) return null;
  return { desde, hasta };
}

// The history (FR-18, US-13): a day or a range of days, part of a plate or
// both, the vehicle type, the state and the account that registered the entry
// or the exit. Without days or a plate it would bring back every stay, so it is
// a 400.
const historyQuery = z
  .strictObject({
    fecha: calendarDay.optional(),
    desde: calendarDay.optional(),
    hasta: calendarDay.optional(),
    placa: plateSearch.optional(),
    tipoVehiculo: z.enum(["CARRO", "MOTO", "BICICLETA"]).optional(),
    estado: z.enum(["ACTIVA", "CERRADA", "ANULADA"]).optional(),
    operador: recordId.optional(),
  })
  .refine((query) => entryDays(query) !== null)
  .refine((query) => entryDays(query) !== undefined || query.placa !== undefined);

// estado=ACTIVA alone is the list of the vehicles inside (FR-10). The history
// needs days or a plate, so no query matches both; with them, estado is one more
// filter of the history.
const listQuery = z.union([
  activeQuery.transform(() => ({ list: "inside" }) as const),
  historyQuery.transform((query) => ({ list: "history", ...query }) as const),
]);

// The most recent stays of a search (NFR-14): a full day of 300 vehicles fits.
const HISTORY_LIMIT = 500;

// A stay id (recordId).
const stayParams = z.object({ id: recordId });

// ADR 0008: a stay in Spanish, as the entry and the list answer it.
function toEstadia(stay: Stay) {
  return {
    id: stay.id,
    placa: stay.plate,
    tipoVehiculo: VEHICLE_TYPE_NAMES[stay.vehicleType],
    color: stay.color,
    marca: stay.brand,
    horaIngreso: stay.entryTime.toISOString(),
  };
}

// The relations a stay of the history needs (toHistorial).
const HISTORY_INCLUDE = { receipt: true, replacedBy: { select: { id: true } } } as const;

// A stay of the history: every state, with its exit and its receipt, if any, and
// the stay that replaced it when it was corrected (BR-17).
function toHistorial(stay: Stay & { receipt: Receipt | null; replacedBy: { id: number } | null }) {
  return {
    ...toEstadia(stay),
    horaSalida: stay.exitTime?.toISOString() ?? null,
    estado: STAY_STATUS_NAMES[stay.status],
    comprobante:
      stay.receipt === null
        ? null
        : { consecutivo: stay.receipt.number, total: stay.receipt.total },
    reemplazadaPor: stay.replacedBy === null ? null : stay.replacedBy.id,
  };
}

// ADR 0008: the receipt with the fields of BR-14. The rate per minute and the cap
// come from the stay, since the receipt keeps only the results (data model,
// decision 5). The cap is null if none was in force at entry (BR-11).
function toComprobante(
  receipt: Receipt & { stay: Stay & { rate: Rate; periodCap: PeriodCap | null } },
) {
  const { stay } = receipt;
  return {
    consecutivo: receipt.number,
    estadiaId: stay.id,
    placa: stay.plate,
    tipoVehiculo: VEHICLE_TYPE_NAMES[stay.vehicleType],
    horaIngreso: stay.entryTime.toISOString(),
    horaSalida: stay.exitTime?.toISOString(),
    minutosCompletos: receipt.fullMinutes,
    valorMinuto: stay.rate.valuePerMinute,
    topePeriodo:
      stay.periodCap === null ? null : { horas: stay.periodCap.hours, valor: stay.periodCap.value },
    subtotal: receipt.subtotal,
    descuentoTope: receipt.capDiscount,
    ajusteRedondeo: receipt.roundingAdjustment,
    total: receipt.total,
  };
}

// The Origin check runs before these routes (app.ts). Each request runs in one
// transaction, decided here, and the response goes out after it commits.
export function createStaysRouter(prisma: PrismaClient): Router {
  const router = Router();

  // FR-07: registers an entry for a signed-in operator or administrator.
  router.post("/", async (req, res) => {
    const token = readSessionToken(req.get("Cookie"));
    const body = entryBody.safeParse(req.body);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const user = token === null ? null : await authenticate(db, { token, now });
      if (user === null) return { kind: "unauthenticated" } as const;
      if (!body.success) return { kind: "invalid" } as const;
      const result = await registerEntry(db, {
        plate: body.data.placa,
        vehicleType: VEHICLE_TYPES[body.data.tipoVehiculo],
        color: body.data.color,
        brand: body.data.marca ?? undefined,
        userId: user.id,
        ip: req.ip ?? "",
        now,
      });
      if (!result.ok) return { kind: result.reason } as const;
      const stay = await db.stay.findUniqueOrThrow({ where: { id: result.stayId } });
      return { kind: "registered", stay } as const;
    });

    switch (outcome.kind) {
      case "unauthenticated":
        sendError(res, 401, "NO_AUTENTICADO", "No hay una sesión activa.");
        return;
      case "invalid":
      case "invalidPlate":
        sendError(res, 400, "ENTRADA_INVALIDA", "Los datos enviados no son válidos.");
        return;
      // BR-03 and FR-09: the rejection was committed with its audit event.
      case "plateActive":
        sendError(
          res,
          409,
          "PLACA_ACTIVA",
          "La placa ya tiene una estadía activa: posible placa clonada.",
        );
        return;
      // BR-19: the rejection was committed with its audit event.
      case "noCapacity":
        sendError(res, 409, "SIN_CUPO", "No quedan cupos para ese tipo de vehículo.");
        return;
      // BR-10: bicycles have no rate until the administrator sets it.
      case "noRate":
        sendError(
          res,
          409,
          "SIN_TARIFA",
          "No hay una tarifa vigente para ese tipo de vehículo: el administrador la configura en Tarifas.",
        );
        return;
      case "registered":
        res.status(201).json(toEstadia(outcome.stay));
    }
  });

  // FR-10: the vehicles inside, newest first. FR-18: the history, for operators
  // and administrators (requirements, section 1.3, decision 5).
  router.get("/", async (req, res) => {
    const token = readSessionToken(req.get("Cookie"));
    const query = listQuery.safeParse(req.query);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const user = token === null ? null : await authenticate(db, { token, now });
      if (user === null) return { kind: "unauthenticated" } as const;
      // Requirements 1.3, decision 5 (A-53): only an administrator filters by
      // operator. An operator gets 403 before validation, and it is logged.
      if (req.query.operador !== undefined && user.role !== "ADMINISTRATOR") {
        await recordAccessDenied(db, {
          userId: user.id,
          ip: req.ip ?? "",
          method: req.method,
          url: req.originalUrl,
          now,
        });
        return { kind: "denied" } as const;
      }
      if (!query.success) return { kind: "invalid" } as const;
      if (query.data.list === "inside") {
        const stays = await db.stay.findMany({
          where: { status: "ACTIVE" },
          orderBy: [{ entryTime: "desc" }, { id: "desc" }],
        });
        return { kind: "listed", stays } as const;
      }
      const { placa, tipoVehiculo, estado, operador } = query.data;
      const days = entryDays(query.data);
      // One more than the limit, to know whether there are more.
      const stays = await db.stay.findMany({
        where: {
          entryTime:
            days == null
              ? undefined
              : { gte: bogotaDay(days.desde).gte, lt: bogotaDay(days.hasta).lt },
          plate: placa === undefined ? undefined : { contains: placa },
          vehicleType: tipoVehiculo === undefined ? undefined : VEHICLE_TYPES[tipoVehiculo],
          status: estado === undefined ? undefined : STAY_STATUSES[estado],
          OR:
            operador === undefined ? undefined : [{ entryById: operador }, { exitById: operador }],
        },
        orderBy: [{ entryTime: "desc" }, { id: "desc" }],
        take: HISTORY_LIMIT + 1,
        include: HISTORY_INCLUDE,
      });
      return { kind: "history", stays } as const;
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
        res.status(200).json({ estadias: outcome.stays.map(toEstadia) });
        return;
      case "history":
        res.status(200).json({
          estadias: outcome.stays.slice(0, HISTORY_LIMIT).map(toHistorial),
          hayMas: outcome.stays.length > HISTORY_LIMIT,
        });
    }
  });

  // FR-12 to FR-14: registers the exit of a stay and issues its receipt. The
  // body is ignored: the server sets the exit time (BR-16). A RangeError from
  // calculateFee rolls the transaction back and reaches the error handler,
  // which answers ERROR_INTERNO without details (NFR-07).
  router.post("/:id/salida", async (req, res) => {
    const token = readSessionToken(req.get("Cookie"));
    const params = stayParams.safeParse(req.params);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const user = token === null ? null : await authenticate(db, { token, now });
      if (user === null) return { kind: "unauthenticated" } as const;
      if (!params.success) return { kind: "invalid" } as const;
      const result = await registerExit(db, {
        stayId: params.data.id,
        userId: user.id,
        ip: req.ip ?? "",
        now,
      });
      if (!result.ok) return { kind: result.reason } as const;
      const receipt = await db.receipt.findUniqueOrThrow({
        where: { id: result.receiptId },
        include: { stay: { include: { rate: true, periodCap: true } } },
      });
      return { kind: "registered", receipt } as const;
    });

    switch (outcome.kind) {
      case "unauthenticated":
        sendError(res, 401, "NO_AUTENTICADO", "No hay una sesión activa.");
        return;
      case "invalid":
        sendError(res, 400, "ENTRADA_INVALIDA", "Los datos enviados no son válidos.");
        return;
      case "notFound":
        sendError(res, 404, "NO_ENCONTRADO", "La estadía no existe.");
        return;
      case "notActive":
        sendError(
          res,
          409,
          "ESTADIA_NO_ACTIVA",
          "La estadía ya no está activa: puede que ya se haya registrado su salida.",
        );
        return;
      case "registered":
        res.status(201).json(toComprobante(outcome.receipt));
    }
  });

  // FR-21 (BR-17): only an administrator corrects an active or closed stay. The
  // stay is voided and replaced in one transaction; the answer is the replacement
  // or, for a closed stay, the replacement's new receipt.
  router.post("/:id/correccion", async (req, res) => {
    const params = stayParams.safeParse(req.params);
    const body = correctionBody.safeParse(req.body);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      if (!params.success || !body.success) return { kind: "invalid" } as const;
      const result = await correctStay(db, {
        stayId: params.data.id,
        seen: SEEN_STATES[body.data.estado ?? "ACTIVA"],
        plate: body.data.placa,
        vehicleType: VEHICLE_TYPES[body.data.tipoVehiculo],
        color: body.data.color,
        brand: body.data.marca,
        reason: body.data.motivo,
        userId: access.user.id,
        ip: req.ip ?? "",
        now,
      });
      if (!result.ok) return { kind: result.reason } as const;
      const stay = await db.stay.findUniqueOrThrow({ where: { id: result.stayId } });
      // A closed stay: its new receipt and the one that was voided with the stay.
      const receipt = await db.receipt.findUnique({
        where: { stayId: stay.id },
        include: { stay: { include: { rate: true, periodCap: true } } },
      });
      if (receipt === null) return { kind: "corrected", stay } as const;
      const voidedReceipt = await db.receipt.findUniqueOrThrow({
        where: { stayId: params.data.id },
      });
      return { kind: "correctedClosed", receipt, voidedReceipt } as const;
    });

    switch (outcome.kind) {
      case "unauthenticated":
        sendError(res, 401, "NO_AUTENTICADO", "No hay una sesión activa.");
        return;
      case "denied":
        sendError(res, 403, "ACCESO_DENEGADO", "No tienes permiso para esta acción.");
        return;
      case "invalid":
      case "invalidPlate":
        sendError(res, 400, "ENTRADA_INVALIDA", "Los datos enviados no son válidos.");
        return;
      case "typeChange":
        sendError(
          res,
          400,
          "TIPO_NO_CORREGIBLE",
          "Una bicicleta no se puede corregir a carro o moto, ni al revés.",
        );
        return;
      case "noChanges":
        sendError(res, 400, "SIN_CAMBIOS", "La corrección no cambia ningún dato.");
        return;
      case "notFound":
        sendError(res, 404, "NO_ENCONTRADO", "La estadía no existe.");
        return;
      case "notActive":
        sendError(
          res,
          409,
          "ESTADIA_NO_ACTIVA",
          "La estadía ya no está activa: puede que ya se haya registrado su salida o que ya se haya corregido.",
        );
        return;
      case "plateActive":
        sendError(res, 409, "PLACA_ACTIVA", "La placa corregida ya tiene una estadía activa.");
        return;
      case "noRate":
        sendError(
          res,
          409,
          "SIN_TARIFA",
          "No había tarifa para ese tipo de vehículo a la hora del ingreso.",
        );
        return;
      case "changed":
        sendError(
          res,
          409,
          "ESTADIA_CAMBIADA",
          "La estadía cambió mientras tanto: puede que ya se haya anulado o corregido. Revísala y vuelve a intentarlo.",
        );
        return;
      case "corrected":
        res.status(201).json({ ...toEstadia(outcome.stay), reemplazaA: outcome.stay.replacesId });
        return;
      // The receipt as the exit answers it, the stay it replaces and the receipt
      // that was voided, so the page can show what changed (BR-17).
      case "correctedClosed":
        res.status(201).json({
          ...toComprobante(outcome.receipt),
          reemplazaA: outcome.receipt.stay.replacesId,
          comprobanteAnulado: {
            consecutivo: outcome.voidedReceipt.number,
            total: outcome.voidedReceipt.total,
          },
        });
    }
  });

  // FR-22 (BR-17): only an administrator corrects an exit registered to the wrong
  // stay (the id). In one transaction, that stay is replaced by an active one and
  // the stay of the vehicle that left is closed with that exit; the answer is its
  // new receipt.
  router.post("/:id/correccion-salida", async (req, res) => {
    const params = stayParams.safeParse(req.params);
    const body = exitCorrectionBody.safeParse(req.body);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      if (!params.success || !body.success || body.data.estadiaSalida === params.data.id) {
        return { kind: "invalid" } as const;
      }
      const result = await correctExit(db, {
        stayId: params.data.id,
        exitStayId: body.data.estadiaSalida,
        reason: body.data.motivo,
        userId: access.user.id,
        ip: req.ip ?? "",
        now,
      });
      if (!result.ok) return { kind: result.reason } as const;
      const receipt = await db.receipt.findUniqueOrThrow({
        where: { id: result.receiptId },
        include: { stay: { include: { rate: true, periodCap: true } } },
      });
      const voidedReceipt = await db.receipt.findUniqueOrThrow({
        where: { stayId: params.data.id },
      });
      return { kind: "corrected", replaced: params.data.id, receipt, voidedReceipt } as const;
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
      case "laterEntry":
        sendError(
          res,
          400,
          "INGRESO_POSTERIOR",
          "El vehículo elegido entró después de esa salida: no pudo ser el que salió.",
        );
        return;
      case "notFound":
        sendError(res, 404, "NO_ENCONTRADO", "La estadía no existe.");
        return;
      case "changed":
        sendError(
          res,
          409,
          "ESTADIA_CAMBIADA",
          "Una de las estadías cambió mientras tanto: puede que ya se haya registrado una salida, anulado o corregido. Revísalas y vuelve a intentarlo.",
        );
        return;
      case "plateActive":
        sendError(
          res,
          409,
          "PLACA_ACTIVA",
          "La placa del vehículo que sigue dentro ya tiene otra estadía activa.",
        );
        return;
      // The new receipt as the exit answers it, the stay replaced and the receipt
      // that was voided, so the page can show what changed (BR-17).
      case "corrected":
        res.status(201).json({
          ...toComprobante(outcome.receipt),
          reemplazaA: outcome.replaced,
          comprobanteAnulado: {
            consecutivo: outcome.voidedReceipt.number,
            total: outcome.voidedReceipt.total,
          },
        });
    }
  });

  // FR-15 (BR-12): only an administrator voids an active or closed stay. The
  // answer is the stay as History shows it, so its row changes in place.
  router.post("/:id/anulacion", async (req, res) => {
    const params = stayParams.safeParse(req.params);
    const body = voidBody.safeParse(req.body);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      if (!params.success || !body.success) return { kind: "invalid" } as const;
      const result = await voidStay(db, {
        stayId: params.data.id,
        seen: SEEN_STATES[body.data.estado],
        reason: body.data.motivo,
        userId: access.user.id,
        ip: req.ip ?? "",
        now,
      });
      if (!result.ok) return { kind: result.reason } as const;
      const stay = await db.stay.findUniqueOrThrow({
        where: { id: params.data.id },
        include: HISTORY_INCLUDE,
      });
      return { kind: "voided", stay } as const;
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
      case "notFound":
        sendError(res, 404, "NO_ENCONTRADO", "La estadía no existe.");
        return;
      case "alreadyVoided":
        sendError(res, 409, "ESTADIA_YA_ANULADA", "La estadía ya estaba anulada.");
        return;
      case "changed":
        sendError(
          res,
          409,
          "ESTADIA_CAMBIADA",
          "La estadía cambió mientras tanto: puede que se haya registrado su salida o que se haya corregido. Revísala y vuelve a intentarlo.",
        );
        return;
      case "voided":
        res.status(200).json(toHistorial(outcome.stay));
    }
  });

  return router;
}
