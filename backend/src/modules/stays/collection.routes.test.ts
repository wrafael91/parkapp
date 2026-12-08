// Tests of GET /api/recaudo and GET /api/recaudo/comprobantes (collection.routes.ts).
import type { Express } from "express";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../app.js";
import { config } from "../../config.js";
import { createPrismaClient } from "../../db.js";
import type { Prisma, PrismaClient, Role, VehicleType } from "../../generated/prisma/client.js";
import { closeCurrentVersions } from "../../versions.test-helper.js";
import { hashSessionToken } from "../accounts/session-token.js";
import { setGracePeriod, setRate } from "../rates/rate-settings.js";
import { correctStay } from "./correction.service.js";
import { registerEntry } from "./entry.service.js";
import { correctExit } from "./exit-correction.service.js";
import { registerExit } from "./exit.service.js";
import { voidStay } from "./void.service.js";

const prisma = createPrismaClient(config.databaseUrl);

afterAll(async () => {
  await prisma.$disconnect();
});

class Rollback extends Error {}

const ORIGIN = "https://rolopark.com";
const IP = "198.51.100.61";
const TOKEN = "token-de-prueba-de-la-ruta-del-recaudo-0001";
const URL = "/api/recaudo";

// Like the other route tests, each test runs as parkapp_app and always rolls
// back. The route's transaction is a savepoint inside the test transaction.
async function withApp(test: (app: Express, db: Prisma.TransactionClient) => Promise<void>) {
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
        await closeCurrentVersions(tx);
        const prismaInTest = {
          $transaction: async (run: (db: Prisma.TransactionClient) => Promise<unknown>) => {
            await tx.$executeRawUnsafe("SAVEPOINT route");
            try {
              const result = await run(tx);
              await tx.$executeRawUnsafe("RELEASE SAVEPOINT route");
              return result;
            } catch (error) {
              await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT route");
              throw error;
            }
          },
        } as unknown as PrismaClient;
        await test(createApp(prismaInTest, { allowedOrigin: ORIGIN }), tx);
        throw new Rollback();
      },
      { timeout: 15_000 },
    );
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

// A user of the given role with an active session, an operator, and the
// production rates and grace period, in force from an hour ago, so the entries
// of these tests (in 2031) get them.
async function setUp(db: Prisma.TransactionClient, role: Role) {
  const user = await db.user.create({
    data: {
      name: "Usuario del recaudo",
      email: "usuario.recaudo@example.com",
      passwordHash: "not-a-real-hash",
      role,
      mustChangePassword: false,
    },
  });
  await db.session.create({
    data: {
      userId: user.id,
      tokenHash: hashSessionToken(TOKEN),
      ip: IP,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  const operator = await db.user.create({
    data: {
      name: "Operador del recaudo",
      email: "operador.recaudo@example.com",
      passwordHash: "not-a-real-hash",
      role: "OPERATOR",
      mustChangePassword: false,
    },
  });
  const ratesFrom = new Date(Date.now() - 60 * 60 * 1000);
  const car = await setRate(db, {
    vehicleType: "CAR",
    valuePerMinute: 230,
    createdById: user.id,
    now: ratesFrom,
  });
  const motorcycle = await setRate(db, {
    vehicleType: "MOTORCYCLE",
    valuePerMinute: 161,
    createdById: user.id,
    now: ratesFrom,
  });
  const bicycle = await setRate(db, {
    vehicleType: "BICYCLE",
    valuePerMinute: 10,
    createdById: user.id,
    now: ratesFrom,
  });
  const grace = await setGracePeriod(db, { minutes: 5, createdById: user.id, now: ratesFrom });
  if (!car.ok || !motorcycle.ok || !bicycle.ok || !grace.ok) throw new Error("setup failed");
  return { user, operator, cookie: `sesion=${TOKEN}` };
}

// A stay that entered and left at the given times, registered without the
// routes. The RCA plates are only for these tests; a bicycle gets a code (BR-20).
async function stay(
  db: Prisma.TransactionClient,
  input: {
    plate: string;
    vehicleType: VehicleType;
    entry: string;
    exit?: string;
    exitById: number;
  },
) {
  const entry = await registerEntry(db, {
    plate: input.plate,
    vehicleType: input.vehicleType,
    color: "Gris",
    userId: input.exitById,
    ip: IP,
    now: new Date(input.entry),
  });
  if (!entry.ok) throw new Error("setup failed");
  if (input.exit !== undefined) {
    const exit = await registerExit(db, {
      stayId: entry.stayId,
      userId: input.exitById,
      ip: IP,
      now: new Date(input.exit),
    });
    if (!exit.ok) throw new Error("setup failed");
  }
  return entry.stayId;
}

// Nginx sends the client's IP in X-Forwarded-For (arquitectura 6.3). A GET does
// not need Origin.
function getCollection(app: Express, query: string, cookie?: string) {
  const req = request(app).get(`${URL}${query}`).set("X-Forwarded-For", IP);
  return cookie === undefined ? req : req.set("Cookie", cookie);
}

const ZERO = { valor: 0, vehiculos: 0 };

// The same period is validated in the summary and in the detail (FR-20).
const INVALID_PERIODS = [
  ["no period", ""],
  ["no end day", "?desde=2031-04-14"],
  ["no start day", "?hasta=2031-04-14"],
  ["a day that does not exist", "?desde=2031-02-29&hasta=2031-03-01"],
  ["a month without its day", "?desde=2031-03&hasta=2031-03-05"],
  ["a day in another format", "?desde=14/04/2031&hasta=2031-04-14"],
  ["a day with a time", "?desde=2031-04-14T00:00&hasta=2031-04-14"],
  ["a period that ends before it starts", "?desde=2031-04-15&hasta=2031-04-14"],
  ["a period of 32 days", "?desde=2031-03-01&hasta=2031-04-01"],
  ["the start day twice", "?desde=2031-04-14&desde=2031-04-15&hasta=2031-04-15"],
  ["an unknown field", "?desde=2031-04-14&hasta=2031-04-14&operador=1"],
] as const;

describe("GET /api/recaudo (FR-20, US-15)", () => {
  it("answers the collection of the period by vehicle type, operator and day, with voided receipts apart", async () => {
    await withApp(async (app, db) => {
      const { user, operator, cookie } = await setUp(db, "ADMINISTRATOR");
      // April 14 in Bogotá: a car for $8.500 (37 minutes) and a motorcycle for
      // $7.200 (45 minutes), whose exit the administrator registered.
      await stay(db, {
        plate: "RCA001",
        vehicleType: "CAR",
        entry: "2031-04-14T13:00:00.000Z",
        exit: "2031-04-14T13:37:50.000Z",
        exitById: operator.id,
      });
      await stay(db, {
        plate: "RCA02A",
        vehicleType: "MOTORCYCLE",
        entry: "2031-04-14T20:00:00.000Z",
        exit: "2031-04-14T20:45:00.000Z",
        exitById: user.id,
      });
      // April 15: a car within the grace period ($0) and a car for $6.650 that
      // left in the last millisecond of the day in Bogotá.
      await stay(db, {
        plate: "RCA003",
        vehicleType: "CAR",
        entry: "2031-04-15T15:00:00.000Z",
        exit: "2031-04-15T15:03:00.000Z",
        exitById: operator.id,
      });
      await stay(db, {
        plate: "RCA007",
        vehicleType: "CAR",
        entry: "2031-04-16T04:30:00.000Z",
        exit: "2031-04-16T04:59:59.999Z",
        exitById: user.id,
      });
      // A car for $1.350 voided after its exit: it keeps its receipt, apart.
      const voidedAfterExit = await stay(db, {
        plate: "RCA004",
        vehicleType: "CAR",
        entry: "2031-04-15T16:00:00.000Z",
        exit: "2031-04-15T16:06:00.000Z",
        exitById: user.id,
      });
      // Not in the period: a car that left a millisecond before it started, one
      // that left when it ended, one still inside and one voided while inside.
      await stay(db, {
        plate: "RCA005",
        vehicleType: "CAR",
        entry: "2031-04-14T04:00:00.000Z",
        exit: "2031-04-14T04:59:59.999Z",
        exitById: operator.id,
      });
      await stay(db, {
        plate: "RCA006",
        vehicleType: "CAR",
        entry: "2031-04-16T04:50:00.000Z",
        exit: "2031-04-16T05:00:00.000Z",
        exitById: operator.id,
      });
      await stay(db, {
        plate: "RCA008",
        vehicleType: "CAR",
        entry: "2031-04-15T10:00:00.000Z",
        exitById: operator.id,
      });
      const voidedInside = await stay(db, {
        plate: "RCA009",
        vehicleType: "CAR",
        entry: "2031-04-15T11:00:00.000Z",
        exitById: operator.id,
      });
      for (const [stayId, seen] of [
        [voidedAfterExit, "CLOSED"],
        [voidedInside, "ACTIVE"],
      ] as const) {
        const voided = await voidStay(db, {
          stayId,
          seen,
          reason: "Prueba del recaudo",
          userId: user.id,
          ip: IP,
          now: new Date("2031-04-15T17:00:00.000Z"),
        });
        if (!voided.ok) throw new Error("setup failed");
      }

      const response = await getCollection(app, "?desde=2031-04-14&hasta=2031-04-15", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        desde: "2031-04-14",
        hasta: "2031-04-15",
        total: { valor: 22_350, vehiculos: 4 },
        porTipoVehiculo: [
          { tipoVehiculo: "CARRO", valor: 15_150, vehiculos: 3 },
          { tipoVehiculo: "MOTO", valor: 7_200, vehiculos: 1 },
          { tipoVehiculo: "BICICLETA", ...ZERO },
        ],
        porOperador: [
          {
            id: user.id,
            nombre: "Usuario del recaudo",
            correo: "usuario.recaudo@example.com",
            valor: 13_850,
            vehiculos: 2,
          },
          {
            id: operator.id,
            nombre: "Operador del recaudo",
            correo: "operador.recaudo@example.com",
            valor: 8_500,
            vehiculos: 2,
          },
        ],
        porDia: [
          { fecha: "2031-04-14", valor: 15_700, vehiculos: 2 },
          { fecha: "2031-04-15", valor: 6_650, vehiculos: 2 },
        ],
        anulados: { valor: 1_350, vehiculos: 1 },
      });
    });
  });

  it("answers zeros and every day of a period without exits", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");

      const response = await getCollection(app, "?desde=2031-05-30&hasta=2031-06-01", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        desde: "2031-05-30",
        hasta: "2031-06-01",
        total: ZERO,
        porTipoVehiculo: [
          { tipoVehiculo: "CARRO", ...ZERO },
          { tipoVehiculo: "MOTO", ...ZERO },
          { tipoVehiculo: "BICICLETA", ...ZERO },
        ],
        porOperador: [],
        porDia: [
          { fecha: "2031-05-30", ...ZERO },
          { fecha: "2031-05-31", ...ZERO },
          { fecha: "2031-06-01", ...ZERO },
        ],
        anulados: ZERO,
      });
    });
  });

  it("accepts a period of 31 days", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");

      const response = await getCollection(app, "?desde=2031-05-01&hasta=2031-05-31", cookie);

      expect(response.status).toBe(200);
      expect(response.body.porDia).toHaveLength(31);
    });
  });

  it("answers 401 NO_AUTENTICADO without a session, before validating the period", async () => {
    await withApp(async (app) => {
      const valid = await getCollection(app, "?desde=2031-04-14&hasta=2031-04-15");
      const invalid = await getCollection(app, "?desde=2031-02-30");

      expect(valid.status).toBe(401);
      expect(valid.body.error.codigo).toBe("NO_AUTENTICADO");
      expect(invalid.status).toBe(401);
    });
  });

  // Requirements, section 1.3: the collection summary is only the administrator's.
  it("answers an operator 403, before validating the period, and logs ACCESO_DENEGADO without the query", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await setUp(db, "OPERATOR");

      const valid = await getCollection(app, "?desde=2031-04-14&hasta=2031-04-15", cookie);
      const invalid = await getCollection(app, "?desde=2031-02-30", cookie);

      expect(valid.status).toBe(403);
      expect(valid.body).toEqual({
        error: { codigo: "ACCESO_DENEGADO", mensaje: "No tienes permiso para esta acción." },
      });
      expect(invalid.status).toBe(403);
      const events = await db.auditEvent.findMany({
        where: { action: "ACCESS_DENIED", userId: user.id },
      });
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({ detail: { metodo: "GET", ruta: URL }, ip: IP });
    });
  });

  it.each(INVALID_PERIODS)("rejects %s with 400 ENTRADA_INVALIDA", async (_case, query) => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");

      const response = await getCollection(app, query, cookie);

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: { codigo: "ENTRADA_INVALIDA", mensaje: "Los datos enviados no son válidos." },
      });
    });
  });
});

// The number of the receipt of a stay, which the sequence assigns at its exit.
async function receiptNumber(db: Prisma.TransactionClient, stayId: number) {
  const receipt = await db.receipt.findUniqueOrThrow({ where: { stayId } });
  return receipt.number;
}

// US-15: the detail of the export, so the accountant checks the numbering and
// sees the voided receipts (R18). It has no plates: accounting does not need them.
describe("GET /api/recaudo/comprobantes (FR-20, US-15)", () => {
  const DETAIL_URL = `${URL}/comprobantes`;

  function getDetail(app: Express, query: string, cookie?: string) {
    return getCollection(app, `/comprobantes${query}`, cookie);
  }

  it("answers every receipt of the period by number, with its entry, voided ones with their reason, without plates", async () => {
    await withApp(async (app, db) => {
      const { user, operator, cookie } = await setUp(db, "ADMINISTRATOR");
      // Registered first, so its number comes before the April 14 ones: the
      // detail goes by number, not by exit time.
      const grace = await stay(db, {
        plate: "RCA003",
        vehicleType: "CAR",
        entry: "2031-04-15T15:00:00.000Z",
        exit: "2031-04-15T15:03:00.000Z",
        exitById: operator.id,
      });
      const car = await stay(db, {
        plate: "RCA001",
        vehicleType: "CAR",
        entry: "2031-04-14T13:00:00.000Z",
        exit: "2031-04-14T13:37:50.000Z",
        exitById: operator.id,
      });
      const motorcycle = await stay(db, {
        plate: "RCA02A",
        vehicleType: "MOTORCYCLE",
        entry: "2031-04-14T20:00:00.000Z",
        exit: "2031-04-14T20:45:00.000Z",
        exitById: user.id,
      });
      const lastMillisecond = await stay(db, {
        plate: "RCA007",
        vehicleType: "CAR",
        entry: "2031-04-16T04:30:00.000Z",
        exit: "2031-04-16T04:59:59.999Z",
        exitById: user.id,
      });
      const voidedAfterExit = await stay(db, {
        plate: "RCA004",
        vehicleType: "CAR",
        entry: "2031-04-15T16:00:00.000Z",
        exit: "2031-04-15T16:06:00.000Z",
        exitById: user.id,
      });
      // Not in the period: a car that left a millisecond before it started, one
      // that left when it ended, one still inside and one voided while inside.
      await stay(db, {
        plate: "RCA005",
        vehicleType: "CAR",
        entry: "2031-04-14T04:00:00.000Z",
        exit: "2031-04-14T04:59:59.999Z",
        exitById: operator.id,
      });
      await stay(db, {
        plate: "RCA006",
        vehicleType: "CAR",
        entry: "2031-04-16T04:50:00.000Z",
        exit: "2031-04-16T05:00:00.000Z",
        exitById: operator.id,
      });
      await stay(db, {
        plate: "RCA008",
        vehicleType: "CAR",
        entry: "2031-04-15T10:00:00.000Z",
        exitById: operator.id,
      });
      const voidedInside = await stay(db, {
        plate: "RCA009",
        vehicleType: "CAR",
        entry: "2031-04-15T11:00:00.000Z",
        exitById: operator.id,
      });
      for (const [stayId, seen] of [
        [voidedAfterExit, "CLOSED"],
        [voidedInside, "ACTIVE"],
      ] as const) {
        const voided = await voidStay(db, {
          stayId,
          seen,
          reason: "Ingreso duplicado por error",
          userId: user.id,
          ip: IP,
          now: new Date("2031-04-15T17:00:00.000Z"),
        });
        if (!voided.ok) throw new Error("setup failed");
      }

      const response = await getDetail(app, "?desde=2031-04-14&hasta=2031-04-15", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        desde: "2031-04-14",
        hasta: "2031-04-15",
        comprobantes: [
          {
            consecutivo: await receiptNumber(db, grace),
            horaIngreso: "2031-04-15T15:00:00.000Z",
            horaSalida: "2031-04-15T15:03:00.000Z",
            tipoVehiculo: "CARRO",
            minutosCompletos: 3,
            total: 0,
            salidaPor: "Operador del recaudo",
            anulado: false,
            motivoAnulacion: null,
          },
          {
            consecutivo: await receiptNumber(db, car),
            horaIngreso: "2031-04-14T13:00:00.000Z",
            horaSalida: "2031-04-14T13:37:50.000Z",
            tipoVehiculo: "CARRO",
            minutosCompletos: 37,
            total: 8_500,
            salidaPor: "Operador del recaudo",
            anulado: false,
            motivoAnulacion: null,
          },
          {
            consecutivo: await receiptNumber(db, motorcycle),
            horaIngreso: "2031-04-14T20:00:00.000Z",
            horaSalida: "2031-04-14T20:45:00.000Z",
            tipoVehiculo: "MOTO",
            minutosCompletos: 45,
            total: 7_200,
            salidaPor: "Usuario del recaudo",
            anulado: false,
            motivoAnulacion: null,
          },
          {
            consecutivo: await receiptNumber(db, lastMillisecond),
            horaIngreso: "2031-04-16T04:30:00.000Z",
            horaSalida: "2031-04-16T04:59:59.999Z",
            tipoVehiculo: "CARRO",
            minutosCompletos: 29,
            total: 6_650,
            salidaPor: "Usuario del recaudo",
            anulado: false,
            motivoAnulacion: null,
          },
          {
            consecutivo: await receiptNumber(db, voidedAfterExit),
            horaIngreso: "2031-04-15T16:00:00.000Z",
            horaSalida: "2031-04-15T16:06:00.000Z",
            tipoVehiculo: "CARRO",
            minutosCompletos: 6,
            total: 1_350,
            salidaPor: "Usuario del recaudo",
            anulado: true,
            motivoAnulacion: "Ingreso duplicado por error",
          },
        ],
      });
      // Data minimization: no plate leaves in the detail.
      expect(response.text).not.toContain("RCA");
    });
  });

  // BR-20: like a plate, a bicycle's code does not leave in the summary or the detail.
  it("adds the bicycles in their own row and lists their receipts without their code", async () => {
    await withApp(async (app, db) => {
      const { operator, cookie } = await setUp(db, "ADMINISTRATOR");
      const bicycle = await stay(db, {
        plate: "",
        vehicleType: "BICYCLE",
        entry: "2031-04-20T14:00:00.000Z",
        exit: "2031-04-20T14:37:00.000Z",
        exitById: operator.id,
      });
      const { plate } = await db.stay.findUniqueOrThrow({ where: { id: bicycle } });

      const summary = await getCollection(app, "?desde=2031-04-20&hasta=2031-04-20", cookie);
      const detail = await getDetail(app, "?desde=2031-04-20&hasta=2031-04-20", cookie);

      expect(summary.status).toBe(200);
      expect(summary.body.total).toEqual({ valor: 350, vehiculos: 1 });
      expect(summary.body.porTipoVehiculo).toEqual([
        { tipoVehiculo: "CARRO", ...ZERO },
        { tipoVehiculo: "MOTO", ...ZERO },
        { tipoVehiculo: "BICICLETA", valor: 350, vehiculos: 1 },
      ]);
      expect(detail.status).toBe(200);
      expect(detail.body.comprobantes).toEqual([
        {
          consecutivo: await receiptNumber(db, bicycle),
          horaIngreso: "2031-04-20T14:00:00.000Z",
          horaSalida: "2031-04-20T14:37:00.000Z",
          tipoVehiculo: "BICICLETA",
          minutosCompletos: 37,
          total: 350,
          salidaPor: "Operador del recaudo",
          anulado: false,
          motivoAnulacion: null,
        },
      ]);
      expect(detail.text).not.toContain(`"${plate}"`);
    });
  });

  it("answers an empty list for a period of 31 days without exits", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");

      const response = await getDetail(app, "?desde=2031-05-01&hasta=2031-05-31", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ desde: "2031-05-01", hasta: "2031-05-31", comprobantes: [] });
    });
  });

  it("answers 401 NO_AUTENTICADO without a session, before validating the period", async () => {
    await withApp(async (app) => {
      const valid = await getDetail(app, "?desde=2031-04-14&hasta=2031-04-15");
      const invalid = await getDetail(app, "?desde=2031-02-30");

      expect(valid.status).toBe(401);
      expect(valid.body.error.codigo).toBe("NO_AUTENTICADO");
      expect(invalid.status).toBe(401);
    });
  });

  it("answers an operator 403, before validating the period, and logs ACCESO_DENEGADO without the query", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await setUp(db, "OPERATOR");

      const valid = await getDetail(app, "?desde=2031-04-14&hasta=2031-04-15", cookie);
      const invalid = await getDetail(app, "?desde=2031-02-30", cookie);

      expect(valid.status).toBe(403);
      expect(valid.body).toEqual({
        error: { codigo: "ACCESO_DENEGADO", mensaje: "No tienes permiso para esta acción." },
      });
      expect(invalid.status).toBe(403);
      const events = await db.auditEvent.findMany({
        where: { action: "ACCESS_DENIED", userId: user.id },
      });
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({ detail: { metodo: "GET", ruta: DETAIL_URL }, ip: IP });
    });
  });

  it.each(INVALID_PERIODS)("rejects %s with 400 ENTRADA_INVALIDA", async (_case, query) => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");

      const response = await getDetail(app, query, cookie);

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: { codigo: "ENTRADA_INVALIDA", mensaje: "Los datos enviados no son válidos." },
      });
    });
  });
});

// Pass from the start, on purpose: the collection reads the receipts as they are,
// and a closed correction only adds a stay and its receipt (FR-21, BR-17).
describe("GET /api/recaudo after correcting a closed stay (FR-21, BR-17)", () => {
  it("counts the new receipt on the exit day, for the operator who registered the exit, and the previous one as voided", async () => {
    await withApp(async (app, db) => {
      const { user, operator, cookie } = await setUp(db, "ADMINISTRATOR");
      // April 20: a motorcycle for $9.650 (60 minutes) that was a car. The
      // administrator corrects it two days later: the car pays $13.800.
      const motorcycle = await stay(db, {
        plate: "RCA10A",
        vehicleType: "MOTORCYCLE",
        entry: "2031-04-20T13:00:00.000Z",
        exit: "2031-04-20T14:00:00.000Z",
        exitById: operator.id,
      });
      const corrected = await correctStay(db, {
        stayId: motorcycle,
        seen: "CLOSED",
        plate: "RCA010",
        vehicleType: "CAR",
        color: "Gris",
        reason: "Era un carro",
        userId: user.id,
        ip: IP,
        now: new Date("2031-04-22T15:00:00.000Z"),
      });
      if (!corrected.ok) throw new Error("setup failed");
      const numbers = await db.receipt.findMany({
        where: { stayId: { in: [motorcycle, corrected.stayId] } },
        orderBy: { number: "asc" },
        select: { number: true },
      });

      const summary = await getCollection(app, "?desde=2031-04-20&hasta=2031-04-22", cookie);
      const detail = await getCollection(
        app,
        "/comprobantes?desde=2031-04-20&hasta=2031-04-22",
        cookie,
      );

      expect(summary.status).toBe(200);
      expect(summary.body).toEqual({
        desde: "2031-04-20",
        hasta: "2031-04-22",
        total: { valor: 13_800, vehiculos: 1 },
        porTipoVehiculo: [
          { tipoVehiculo: "CARRO", valor: 13_800, vehiculos: 1 },
          { tipoVehiculo: "MOTO", ...ZERO },
          { tipoVehiculo: "BICICLETA", ...ZERO },
        ],
        porOperador: [
          {
            id: operator.id,
            nombre: "Operador del recaudo",
            correo: "operador.recaudo@example.com",
            valor: 13_800,
            vehiculos: 1,
          },
        ],
        porDia: [
          { fecha: "2031-04-20", valor: 13_800, vehiculos: 1 },
          { fecha: "2031-04-21", ...ZERO },
          { fecha: "2031-04-22", ...ZERO },
        ],
        anulados: { valor: 9_650, vehiculos: 1 },
      });
      expect(detail.status).toBe(200);
      expect(detail.body.comprobantes).toEqual([
        {
          consecutivo: numbers[0]?.number,
          horaIngreso: "2031-04-20T13:00:00.000Z",
          horaSalida: "2031-04-20T14:00:00.000Z",
          tipoVehiculo: "MOTO",
          minutosCompletos: 60,
          total: 9_650,
          salidaPor: "Operador del recaudo",
          anulado: true,
          motivoAnulacion: "Era un carro",
        },
        {
          consecutivo: numbers[1]?.number,
          horaIngreso: "2031-04-20T13:00:00.000Z",
          horaSalida: "2031-04-20T14:00:00.000Z",
          tipoVehiculo: "CARRO",
          minutosCompletos: 60,
          total: 13_800,
          salidaPor: "Operador del recaudo",
          anulado: false,
          motivoAnulacion: null,
        },
      ]);
    });
  });
});

// Pass from the start, on purpose: the collection reads the receipts as they are,
// and a corrected exit voids a receipt and issues another one (FR-22, BR-17).
describe("GET /api/recaudo after correcting an exit registered to the wrong stay (FR-22)", () => {
  it("counts the new receipt on the exit day, for the operator who registered the exit, and the previous one as voided", async () => {
    await withApp(async (app, db) => {
      const { user, operator, cookie } = await setUp(db, "ADMINISTRATOR");
      // April 20: a motorcycle left after 60 minutes, but its exit was registered
      // to a car that entered at the same time, for $13.800. The administrator
      // corrects it two days later: the motorcycle pays $9.650.
      const car = await stay(db, {
        plate: "RCB010",
        vehicleType: "CAR",
        entry: "2031-04-20T13:00:00.000Z",
        exit: "2031-04-20T14:00:00.000Z",
        exitById: operator.id,
      });
      const motorcycle = await stay(db, {
        plate: "RCB10A",
        vehicleType: "MOTORCYCLE",
        entry: "2031-04-20T13:00:00.000Z",
        exitById: operator.id,
      });
      const corrected = await correctExit(db, {
        stayId: car,
        exitStayId: motorcycle,
        reason: "La salida era de la moto",
        userId: user.id,
        ip: IP,
        now: new Date("2031-04-22T15:00:00.000Z"),
      });
      if (!corrected.ok) throw new Error("setup failed");
      const numbers = await db.receipt.findMany({
        where: { stayId: { in: [car, motorcycle] } },
        orderBy: { number: "asc" },
        select: { number: true },
      });

      const summary = await getCollection(app, "?desde=2031-04-20&hasta=2031-04-22", cookie);
      const detail = await getCollection(
        app,
        "/comprobantes?desde=2031-04-20&hasta=2031-04-22",
        cookie,
      );

      expect(summary.status).toBe(200);
      expect(summary.body).toEqual({
        desde: "2031-04-20",
        hasta: "2031-04-22",
        total: { valor: 9_650, vehiculos: 1 },
        porTipoVehiculo: [
          { tipoVehiculo: "CARRO", ...ZERO },
          { tipoVehiculo: "MOTO", valor: 9_650, vehiculos: 1 },
          { tipoVehiculo: "BICICLETA", ...ZERO },
        ],
        porOperador: [
          {
            id: operator.id,
            nombre: "Operador del recaudo",
            correo: "operador.recaudo@example.com",
            valor: 9_650,
            vehiculos: 1,
          },
        ],
        porDia: [
          { fecha: "2031-04-20", valor: 9_650, vehiculos: 1 },
          { fecha: "2031-04-21", ...ZERO },
          { fecha: "2031-04-22", ...ZERO },
        ],
        anulados: { valor: 13_800, vehiculos: 1 },
      });
      expect(detail.status).toBe(200);
      expect(detail.body.comprobantes).toEqual([
        {
          consecutivo: numbers[0]?.number,
          horaIngreso: "2031-04-20T13:00:00.000Z",
          horaSalida: "2031-04-20T14:00:00.000Z",
          tipoVehiculo: "CARRO",
          minutosCompletos: 60,
          total: 13_800,
          salidaPor: "Operador del recaudo",
          anulado: true,
          motivoAnulacion: "La salida era de la moto",
        },
        {
          consecutivo: numbers[1]?.number,
          horaIngreso: "2031-04-20T13:00:00.000Z",
          horaSalida: "2031-04-20T14:00:00.000Z",
          tipoVehiculo: "MOTO",
          minutosCompletos: 60,
          total: 9_650,
          salidaPor: "Operador del recaudo",
          anulado: false,
          motivoAnulacion: null,
        },
      ]);
    });
  });
});
