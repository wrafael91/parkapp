import { Router } from "express";
import { z } from "zod";
import { bogotaDay } from "../../domain/bogota-day.js";
import {
  type Collected,
  type CollectedReceipt,
  type CollectionSummary,
  isCollectionPeriod,
  summarizeCollection,
} from "../../domain/collection.js";
import type { PrismaClient, User, VehicleType } from "../../generated/prisma/client.js";
import { sendError } from "../../middleware/errors.js";
import { authorizeAdministrator } from "../accounts/authorize.js";

// FR-20: two days in Bogotá (ADR 0008), in order and at most 31 days apart,
// both included. Strict: a filter the summary does not have is a 400.
const periodQuery = z
  .strictObject({ desde: z.string(), hasta: z.string() })
  .refine(({ desde, hasta }) => isCollectionPeriod(desde, hasta));

// ADR 0008: the same names of the vehicle types as the stays.
const VEHICLE_TYPE_NAMES = {
  CAR: "CARRO",
  MOTORCYCLE: "MOTO",
  BICYCLE: "BICICLETA",
} as const satisfies Record<VehicleType, string>;

// ADR 0008: money in pesos as integers, and vehicles as receipts.
function toMonto({ amount, vehicles }: Collected) {
  return { valor: amount, vehiculos: vehicles };
}

function toRecaudo(
  period: { desde: string; hasta: string },
  summary: CollectionSummary,
  users: Map<number, Pick<User, "name" | "email">>,
) {
  return {
    ...period,
    total: toMonto(summary.total),
    porTipoVehiculo: [
      { tipoVehiculo: "CARRO", ...toMonto(summary.byVehicleType.CAR) },
      { tipoVehiculo: "MOTO", ...toMonto(summary.byVehicleType.MOTORCYCLE) },
      { tipoVehiculo: "BICICLETA", ...toMonto(summary.byVehicleType.BICYCLE) },
    ],
    porOperador: summary.byOperator.map(({ userId, ...collected }) => ({
      id: userId,
      nombre: users.get(userId)?.name,
      correo: users.get(userId)?.email,
      ...toMonto(collected),
    })),
    porDia: summary.byDay.map(({ day, ...collected }) => ({ fecha: day, ...toMonto(collected) })),
    anulados: toMonto(summary.voided),
  };
}

// The Origin check does not apply to a GET (app.ts). The request runs in one
// transaction, and the response goes out after it commits, so a 403 is logged.
export function createCollectionRouter(prisma: PrismaClient): Router {
  const router = Router();

  // FR-20 and US-15: only an administrator sees the money and the vehicles of a
  // period (requirements, section 1.3). The receipts of the stays that left in
  // it are read here, and summarizeCollection adds them up.
  router.get("/", async (req, res) => {
    const query = periodQuery.safeParse(req.query);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      if (!query.success) return { kind: "invalid" } as const;
      const { desde, hasta } = query.data;
      // A closed stay, or one voided after its exit, has its exit and its
      // receipt (RI-04). A stay voided while inside has neither.
      const rows = await db.receipt.findMany({
        where: { stay: { exitTime: { gte: bogotaDay(desde).gte, lt: bogotaDay(hasta).lt } } },
        select: {
          total: true,
          stay: { select: { vehicleType: true, exitTime: true, exitById: true, status: true } },
        },
      });
      const receipts = rows.map(({ total, stay }): CollectedReceipt => {
        if (stay.exitTime === null || stay.exitById === null) {
          throw new Error("A receipt without the exit of its stay");
        }
        return {
          vehicleType: stay.vehicleType,
          exitTime: stay.exitTime,
          exitById: stay.exitById,
          total,
          voided: stay.status === "VOIDED",
        };
      });
      const summary = summarizeCollection({ from: desde, to: hasta, receipts });
      const users = await db.user.findMany({
        where: { id: { in: summary.byOperator.map((operator) => operator.userId) } },
        select: { id: true, name: true, email: true },
      });
      return {
        kind: "summarized",
        recaudo: toRecaudo(
          { desde, hasta },
          summary,
          new Map(users.map((user) => [user.id, user])),
        ),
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
      case "summarized":
        res.status(200).json(outcome.recaudo);
    }
  });

  // US-15: the detail of the export, every receipt of the stays that left in the
  // period, by number, so the accountant checks the numbering and sees the voided
  // ones with their reason (R18). The entry and the exit let anyone check the
  // minutes of each charge. Without plates: accounting does not need them
  // (data minimization, Ley 1581 de 2012; A-53). Only for an administrator.
  router.get("/comprobantes", async (req, res) => {
    const query = periodQuery.safeParse(req.query);
    const now = new Date();
    const outcome = await prisma.$transaction(async (db) => {
      const access = await authorizeAdministrator(db, req, now);
      if (access.kind !== "allowed") return access;
      if (!query.success) return { kind: "invalid" } as const;
      const { desde, hasta } = query.data;
      const rows = await db.receipt.findMany({
        where: { stay: { exitTime: { gte: bogotaDay(desde).gte, lt: bogotaDay(hasta).lt } } },
        orderBy: { number: "asc" },
        select: {
          number: true,
          fullMinutes: true,
          total: true,
          stay: {
            select: {
              vehicleType: true,
              entryTime: true,
              exitTime: true,
              status: true,
              voidReason: true,
              exitBy: { select: { name: true } },
            },
          },
        },
      });
      const comprobantes = rows.map(({ number, fullMinutes, total, stay }) => {
        if (stay.exitTime === null || stay.exitBy === null) {
          throw new Error("A receipt without the exit of its stay");
        }
        return {
          consecutivo: number,
          horaIngreso: stay.entryTime.toISOString(),
          horaSalida: stay.exitTime.toISOString(),
          tipoVehiculo: VEHICLE_TYPE_NAMES[stay.vehicleType],
          minutosCompletos: fullMinutes,
          total,
          salidaPor: stay.exitBy.name,
          anulado: stay.status === "VOIDED",
          motivoAnulacion: stay.voidReason,
        };
      });
      return { kind: "listed", detalle: { desde, hasta, comprobantes } } as const;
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
        res.status(200).json(outcome.detalle);
    }
  });

  return router;
}
