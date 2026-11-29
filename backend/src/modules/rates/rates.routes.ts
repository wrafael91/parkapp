import { Router } from "express";
import { z } from "zod";
import type {
  LegalCap,
  PeriodCap,
  PrismaClient,
  Rate,
  VehicleType,
} from "../../generated/prisma/client.js";
import { sendError } from "../../middleware/errors.js";
import { authorizeAdministrator } from "../accounts/authorize.js";
import { deactivatePeriodCap, setPeriodCap } from "./period-cap.js";
import { setGracePeriod, setRate } from "./rate-settings.js";

// The @map values of schema.prisma (ADR 0008, decision 4), in the order the
// screen shows them.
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

// ADR 0008: the contract is in Spanish. Any number gets through the schema, so
// the rules of setRate and setGracePeriod decide (RI-09, RI-10).
const rateBody = z.object({
  tipoVehiculo: z.enum(["CARRO", "MOTO", "BICICLETA"]),
  valorMinuto: z.number(),
});
const gracePeriodBody = z.object({ minutos: z.number() });
// { horas, valor } turns the cap on or changes it, and { activo: false } turns it
// off (ADR 0008). setPeriodCap decides RI-20; the route only adds the upper limit
// of the value (criterion 8 of #14), so a typo cannot set an absurd cap.
const MAX_PERIOD_CAP_VALUE = 1_000_000;
const periodCapBody = z.union([
  z.object({ activo: z.literal(false) }),
  z.object({ horas: z.number(), valor: z.number().max(MAX_PERIOD_CAP_VALUE) }),
]);

function current(now: Date) {
  return { validFrom: { lte: now }, OR: [{ validTo: null }, { validTo: { gt: now } }] };
}

// ADR 0008: a rate in Spanish, with the legal cap the screen shows (FR-16). A type
// without a rate yet, as bicycles until the administrator sets it (BR-20), has
// null in valorMinuto and vigenteDesde.
function toTarifa(vehicleType: VehicleType, legalCap: LegalCap, rate: Rate | null) {
  return {
    tipoVehiculo: VEHICLE_TYPE_NAMES[vehicleType],
    valorMinuto: rate?.valuePerMinute ?? null,
    topeLegal: legalCap.valuePerMinute,
    vigenteDesde: rate?.validFrom.toISOString() ?? null,
  };
}

// ADR 0008: the cap in Spanish, or null when it is off.
function toTopePeriodo(periodCap: PeriodCap | null) {
  if (periodCap === null) return null;
  return {
    horas: periodCap.hours,
    valor: periodCap.value,
    vigenteDesde: periodCap.validFrom.toISOString(),
  };
}

const NO_SESSION = "No hay una sesión activa.";
const NOT_ALLOWED = "No tienes permiso para esta acción.";
const INVALID = "Los datos enviados no son válidos.";

// The Origin check runs before these routes (app.ts). Each request runs in one
// transaction, and the response goes out after it commits, so a 403 is logged.
export function createRatesRouter(prisma: PrismaClient): Router {
  const router = Router();

  // FR-16: each vehicle type with a legal cap in force, with its current rate.
  router.get("/", async (req, res) => {
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      const tarifas = [];
      for (const vehicleType of Object.values(VEHICLE_TYPES)) {
        const legalCap = await db.legalCap.findFirst({ where: { vehicleType, ...current(now) } });
        if (legalCap === null) continue;
        const rate = await db.rate.findFirst({ where: { vehicleType, ...current(now) } });
        tarifas.push(toTarifa(vehicleType, legalCap, rate));
      }
      return { kind: "listed", tarifas } as const;
    });

    switch (outcome.kind) {
      case "unauthenticated":
        sendError(res, 401, "NO_AUTENTICADO", NO_SESSION);
        return;
      case "denied":
        sendError(res, 403, "ACCESO_DENEGADO", NOT_ALLOWED);
        return;
      case "listed":
        res.status(200).json({ tarifas: outcome.tarifas });
    }
  });

  // FR-16: a new rate version, valid from now; the previous one is kept (BR-11).
  router.post("/", async (req, res) => {
    const body = rateBody.safeParse(req.body);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      if (!body.success) return { kind: "invalid" } as const;
      const result = await setRate(db, {
        vehicleType: VEHICLE_TYPES[body.data.tipoVehiculo],
        valuePerMinute: body.data.valorMinuto,
        createdById: access.user.id,
        now,
        changedBy: { userId: access.user.id, ip: req.ip ?? "" },
      });
      if (!result.ok) {
        if (result.reason === "invalidValue") return { kind: "invalid" } as const;
        if (result.reason === "aboveLegalCap") {
          return { kind: "aboveLegalCap", legalCap: result.legalCap } as const;
        }
        return { kind: "noLegalCap" } as const;
      }
      const rate = await db.rate.findUniqueOrThrow({
        where: { id: result.rateId },
        include: { legalCap: true },
      });
      return { kind: "created", tarifa: toTarifa(rate.vehicleType, rate.legalCap, rate) } as const;
    });

    switch (outcome.kind) {
      case "unauthenticated":
        sendError(res, 401, "NO_AUTENTICADO", NO_SESSION);
        return;
      case "denied":
        sendError(res, 403, "ACCESO_DENEGADO", NOT_ALLOWED);
        return;
      case "invalid":
        sendError(res, 400, "ENTRADA_INVALIDA", INVALID);
        return;
      // BR-10: nothing changes, and the message names the current cap.
      case "aboveLegalCap":
        sendError(
          res,
          400,
          "TARIFA_SUPERA_TOPE",
          `La tarifa supera el tope legal vigente ($${outcome.legalCap} por minuto).`,
        );
        return;
      // Only if the legal caps migration were missing (BR-15).
      case "noLegalCap":
        sendError(res, 409, "SIN_TOPE_LEGAL", "No hay un tope legal vigente para ese vehículo.");
        return;
      case "created":
        res.status(201).json(outcome.tarifa);
    }
  });

  return router;
}

// ADR 0008: the grace period exists once, so its route is singular.
export function createGracePeriodRouter(prisma: PrismaClient): Router {
  const router = Router();

  // FR-17: the current grace period, or null minutes if none was loaded.
  router.get("/", async (req, res) => {
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      const gracePeriod = await db.gracePeriod.findFirst({ where: current(now) });
      return { kind: "found", gracePeriod } as const;
    });

    switch (outcome.kind) {
      case "unauthenticated":
        sendError(res, 401, "NO_AUTENTICADO", NO_SESSION);
        return;
      case "denied":
        sendError(res, 403, "ACCESO_DENEGADO", NOT_ALLOWED);
        return;
      case "found":
        res.status(200).json({
          minutos: outcome.gracePeriod?.minutes ?? null,
          vigenteDesde: outcome.gracePeriod?.validFrom.toISOString() ?? null,
        });
    }
  });

  // FR-17: a new version that applies only to later entries (BR-11).
  router.post("/", async (req, res) => {
    const body = gracePeriodBody.safeParse(req.body);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      if (!body.success) return { kind: "invalid" } as const;
      const result = await setGracePeriod(db, {
        minutes: body.data.minutos,
        createdById: access.user.id,
        now,
        changedBy: { userId: access.user.id, ip: req.ip ?? "" },
      });
      if (!result.ok) return { kind: "invalid" } as const;
      const gracePeriod = await db.gracePeriod.findUniqueOrThrow({
        where: { id: result.gracePeriodId },
      });
      return { kind: "created", gracePeriod } as const;
    });

    switch (outcome.kind) {
      case "unauthenticated":
        sendError(res, 401, "NO_AUTENTICADO", NO_SESSION);
        return;
      case "denied":
        sendError(res, 403, "ACCESO_DENEGADO", NOT_ALLOWED);
        return;
      case "invalid":
        sendError(res, 400, "ENTRADA_INVALIDA", INVALID);
        return;
      case "created":
        res.status(201).json({
          minutos: outcome.gracePeriod.minutes,
          vigenteDesde: outcome.gracePeriod.validFrom.toISOString(),
        });
    }
  });

  return router;
}

// ADR 0008: the cap exists once, like the grace period, so its route is singular.
export function createPeriodCapRouter(prisma: PrismaClient): Router {
  const router = Router();

  // FR-23: the cap in force, or null if it is off (BR-18).
  router.get("/", async (req, res) => {
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      const periodCap = await db.periodCap.findFirst({ where: current(now) });
      return { kind: "found", periodCap } as const;
    });

    switch (outcome.kind) {
      case "unauthenticated":
        sendError(res, 401, "NO_AUTENTICADO", NO_SESSION);
        return;
      case "denied":
        sendError(res, 403, "ACCESO_DENEGADO", NOT_ALLOWED);
        return;
      case "found":
        res.status(200).json({ topePeriodo: toTopePeriodo(outcome.periodCap) });
    }
  });

  // FR-23: turns the cap on or changes it (a new version), or turns it off (the
  // version in force is closed). The stays inside keep their cap (BR-11).
  router.post("/", async (req, res) => {
    const body = periodCapBody.safeParse(req.body);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      if (!body.success) return { kind: "invalid" } as const;
      const changedBy = { userId: access.user.id, ip: req.ip ?? "" };
      if ("activo" in body.data) {
        const result = await deactivatePeriodCap(db, { now, changedBy });
        return result.ok ? ({ kind: "deactivated" } as const) : ({ kind: "noPeriodCap" } as const);
      }
      const result = await setPeriodCap(db, {
        hours: body.data.horas,
        value: body.data.valor,
        now,
        changedBy,
      });
      if (!result.ok) return { kind: "invalid" } as const;
      const periodCap = await db.periodCap.findUniqueOrThrow({ where: { id: result.periodCapId } });
      return { kind: "created", periodCap } as const;
    });

    switch (outcome.kind) {
      case "unauthenticated":
        sendError(res, 401, "NO_AUTENTICADO", NO_SESSION);
        return;
      case "denied":
        sendError(res, 403, "ACCESO_DENEGADO", NOT_ALLOWED);
        return;
      case "invalid":
        sendError(res, 400, "ENTRADA_INVALIDA", INVALID);
        return;
      case "noPeriodCap":
        sendError(res, 409, "SIN_TOPE_PERIODO", "No hay un tope por periodo activo.");
        return;
      case "deactivated":
        res.status(200).json({ topePeriodo: null });
        return;
      case "created":
        res.status(201).json({ topePeriodo: toTopePeriodo(outcome.periodCap) });
    }
  });

  return router;
}
