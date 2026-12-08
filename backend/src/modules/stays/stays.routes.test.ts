import type { Express } from "express";
import request from "supertest";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import { config } from "../../config.js";
import { createPrismaClient } from "../../db.js";
import type { Prisma, PrismaClient, VehicleType } from "../../generated/prisma/client.js";
import { hashSessionToken } from "../accounts/session-token.js";
import { setCapacity } from "../capacity/capacity.js";
import { setGracePeriod, setRate } from "../rates/rate-settings.js";
import { correctStay } from "./correction.service.js";
import { registerEntry } from "./entry.service.js";
import { registerExit } from "./exit.service.js";
import { closeCurrentVersions } from "../../versions.test-helper.js";

const prisma = createPrismaClient(config.databaseUrl);

afterAll(async () => {
  await prisma.$disconnect();
});

afterEach(() => {
  vi.restoreAllMocks();
});

class Rollback extends Error {}

const ORIGIN = "https://rolopark.com";
const IP = "198.51.100.41";
const TOKEN = "token-de-prueba-de-las-rutas-de-estadias-0001";

// Like the session routes, each test runs as parkapp_app and always rolls back.
// The route's transaction is a savepoint inside the test transaction, so a
// route that throws loses its writes, as it would in production. The current
// versions are closed first, so the spaces of a development database (BR-19) do
// not reject the entries of these tests.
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

// An operator with an active session, plus the rates and the grace period that
// every entry needs (BR-11). Returns the Cookie header the browser would send.
async function signedInOperator(db: Prisma.TransactionClient) {
  const user = await db.user.create({
    data: {
      name: "Operador de rutas",
      email: "operador.rutas@example.com",
      passwordHash: "not-a-real-hash",
      role: "OPERATOR",
      mustChangePassword: false,
    },
  });
  const now = new Date();
  await db.session.create({
    data: {
      userId: user.id,
      tokenHash: hashSessionToken(TOKEN),
      ip: IP,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    },
  });
  const car = await setRate(db, {
    vehicleType: "CAR",
    valuePerMinute: 200,
    createdById: user.id,
    now,
  });
  const motorcycle = await setRate(db, {
    vehicleType: "MOTORCYCLE",
    valuePerMinute: 150,
    createdById: user.id,
    now,
  });
  const grace = await setGracePeriod(db, { minutes: 5, createdById: user.id, now });
  if (!car.ok || !motorcycle.ok || !grace.ok) throw new Error("setup failed");
  return { user, cookie: `sesion=${TOKEN}` };
}

// BR-20: signedInOperator gives bicycles no rate, as in production until the
// administrator sets it.
async function setBicycleRate(db: Prisma.TransactionClient, userId: number) {
  const result = await setRate(db, {
    vehicleType: "BICYCLE",
    valuePerMinute: 10,
    createdById: userId,
    now: new Date(Date.now() - 60_000),
  });
  if (!result.ok) throw new Error("setup failed");
}

// Nginx sends the client's IP in X-Forwarded-For (arquitectura 6.3).
function postEntry(app: Express, body: object, cookie?: string) {
  const req = request(app).post("/api/estadias").set("Origin", ORIGIN).set("X-Forwarded-For", IP);
  return (cookie === undefined ? req : req.set("Cookie", cookie)).send(body);
}

const CAR = { placa: "tst-123", tipoVehiculo: "CARRO", color: " Rojo ", marca: " Mazda " };

describe("POST /api/estadias (FR-07, ADR 0008)", () => {
  it("registers the entry and answers 201 with the stay in Spanish", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const before = Date.now();

      const response = await postEntry(app, CAR, cookie);

      expect(response.status).toBe(201);
      expect(response.body).toEqual({
        id: expect.any(Number),
        placa: "TST123",
        tipoVehiculo: "CARRO",
        color: "Rojo",
        marca: "Mazda",
        horaIngreso: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      });
      const stay = await db.stay.findUniqueOrThrow({ where: { id: response.body.id } });
      expect(stay).toMatchObject({ status: "ACTIVE", entryById: user.id });
      expect(stay.entryTime.toISOString()).toBe(response.body.horaIngreso);
      expect(stay.entryTime.getTime()).toBeGreaterThanOrEqual(before);
      // NFR-12: the event carries the client IP that Nginx sends (A-25).
      const event = await db.auditEvent.findFirstOrThrow({
        where: { action: "ENTRY_REGISTERED", entityId: stay.id },
      });
      expect(event).toMatchObject({ userId: user.id, ip: IP });
    });
  });

  it("registers a motorcycle without a brand and answers marca null", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await signedInOperator(db);

      const response = await postEntry(
        app,
        { placa: "TST12A", tipoVehiculo: "MOTO", color: "Negro" },
        cookie,
      );

      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({ placa: "TST12A", tipoVehiculo: "MOTO", marca: null });
    });
  });

  it("registers a bicycle without a plate and answers 201 with its code (BR-20)", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      await setBicycleRate(db, user.id);

      const response = await postEntry(app, { tipoVehiculo: "BICICLETA", color: "Verde" }, cookie);
      // A plate sent for a bicycle is ignored: the system gives the code (RI-22).
      const withPlate = await postEntry(
        app,
        { placa: "TST123", tipoVehiculo: "BICICLETA", color: "Roja", marca: "GW" },
        cookie,
      );

      expect(response.status).toBe(201);
      expect(response.body).toEqual({
        id: expect.any(Number),
        placa: expect.stringMatching(/^B[1-9][0-9]*$/),
        tipoVehiculo: "BICICLETA",
        color: "Verde",
        marca: null,
        horaIngreso: expect.any(String),
      });
      expect(withPlate.status).toBe(201);
      expect(withPlate.body).toMatchObject({ tipoVehiculo: "BICICLETA", marca: "GW" });
      expect(Number(withPlate.body.placa.slice(1))).toBe(Number(response.body.placa.slice(1)) + 1);
      expect(await db.stay.count({ where: { plate: "TST123" } })).toBe(0);
    });
  });

  it("answers 409 SIN_TARIFA to a vehicle type without a rate and registers nothing", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);

      const response = await postEntry(app, { tipoVehiculo: "BICICLETA", color: "Verde" }, cookie);

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        error: {
          codigo: "SIN_TARIFA",
          mensaje:
            "No hay una tarifa vigente para ese tipo de vehículo: el administrador la configura en Tarifas.",
        },
      });
      expect(await db.stay.count({ where: { entryById: user.id } })).toBe(0);
    });
  });

  it("ignores an entry time sent by the client (BR-16)", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await signedInOperator(db);

      const response = await postEntry(
        app,
        { ...CAR, horaIngreso: "2020-01-01T00:00:00.000Z" },
        cookie,
      );

      expect(response.status).toBe(201);
      expect(response.body.horaIngreso).not.toBe("2020-01-01T00:00:00.000Z");
      expect(new Date(response.body.horaIngreso).getFullYear()).toBeGreaterThan(2020);
    });
  });

  it.each([
    ["no cookie", undefined],
    ["an unknown token", "sesion=token-inventado"],
  ])(
    "answers a request with %s with 401 NO_AUTENTICADO and registers nothing",
    async (_case, cookie) => {
      await withApp(async (app, db) => {
        await signedInOperator(db);

        const response = await postEntry(app, CAR, cookie);

        expect(response.status).toBe(401);
        expect(response.body.error.codigo).toBe("NO_AUTENTICADO");
        expect(await db.stay.count({ where: { plate: "TST123" } })).toBe(0);
      });
    },
  );
});

describe("POST /api/estadias validation (NFR-06, FR-08)", () => {
  it.each([
    ["no plate", { tipoVehiculo: "CARRO", color: "Rojo" }],
    ["a plate over 20 characters", { ...CAR, placa: "A".repeat(21) }],
    ["an unknown vehicle type", { ...CAR, tipoVehiculo: "BUS" }],
    ["the internal bicycle type", { tipoVehiculo: "BICYCLE", color: "Rojo" }],
    ["the internal vehicle type", { ...CAR, tipoVehiculo: "CAR" }],
    ["a color with only spaces", { ...CAR, color: "   " }],
    ["a color over 30 characters", { ...CAR, color: "a".repeat(31) }],
    ["a brand over 40 characters", { ...CAR, marca: "a".repeat(41) }],
    ["a brand that is not text", { ...CAR, marca: 7 }],
    ["a car plate with the motorcycle format", { ...CAR, placa: "TST12A" }],
    ["a motorcycle plate with the car format", { ...CAR, tipoVehiculo: "MOTO" }],
  ])("rejects a body with %s with 400 ENTRADA_INVALIDA", async (_case, body) => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);

      const response = await postEntry(app, body, cookie);

      expect(response.status).toBe(400);
      expect(response.body.error.codigo).toBe("ENTRADA_INVALIDA");
      expect(await db.stay.count({ where: { entryById: user.id } })).toBe(0);
      expect(await db.auditEvent.count({ where: { userId: user.id } })).toBe(0);
    });
  });

  it("rejects an entry without Origin before touching the database (section 7.4)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);

      const response = await request(app)
        .post("/api/estadias")
        .set("X-Forwarded-For", IP)
        .set("Cookie", cookie)
        .send(CAR);

      expect(response.status).toBe(403);
      expect(response.body.error.codigo).toBe("ORIGEN_NO_PERMITIDO");
      expect(await db.stay.count({ where: { entryById: user.id } })).toBe(0);
    });
  });

  it("answers 401 before validating the body of a request without a session", async () => {
    await withApp(async (app) => {
      const response = await postEntry(app, { placa: "" });

      expect(response.status).toBe(401);
      expect(response.body.error.codigo).toBe("NO_AUTENTICADO");
    });
  });
});

describe("POST /api/estadias with a plate that is already inside (BR-03, FR-09)", () => {
  it("answers 409 PLACA_ACTIVA and keeps the audit event", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const first = await postEntry(app, CAR, cookie);

      const response = await postEntry(app, { ...CAR, color: "Azul" }, cookie);

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        error: {
          codigo: "PLACA_ACTIVA",
          mensaje: "La placa ya tiene una estadía activa: posible placa clonada.",
        },
      });
      expect(await db.stay.count({ where: { plate: "TST123" } })).toBe(1);
      // The rejection is committed, not rolled back: the event stays in the log.
      const event = await db.auditEvent.findFirstOrThrow({
        where: { action: "ENTRY_REJECTED_ACTIVE_PLATE", userId: user.id },
      });
      expect(event).toMatchObject({ entityId: first.body.id, ip: IP });
      expect(event.detail).toEqual({ tipo_vehiculo: "CARRO", color: "Azul", marca: "Mazda" });
    });
  });
});

describe("POST /api/estadias when its vehicle type has no spaces left (BR-19)", () => {
  it("answers 409 SIN_CUPO, keeps the audit event and lets motorcycles in", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const carsInside = await db.stay.count({ where: { vehicleType: "CAR", status: "ACTIVE" } });
      const spaces = await setCapacity(db, {
        vehicleType: "CAR",
        spaces: carsInside,
        now: new Date(Date.now() - 60_000),
        changedBy: { userId: user.id, ip: IP },
      });

      const response = await postEntry(app, CAR, cookie);
      const motorcycle = await postEntry(
        app,
        { placa: "TST12A", tipoVehiculo: "MOTO", color: "Negro" },
        cookie,
      );

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        error: { codigo: "SIN_CUPO", mensaje: "No quedan cupos para ese tipo de vehículo." },
      });
      expect(await db.stay.count({ where: { plate: "TST123" } })).toBe(0);
      // The rejection is committed, not rolled back: the event stays in the log.
      const event = await db.auditEvent.findFirstOrThrow({
        where: { action: "ENTRY_REJECTED_NO_CAPACITY", userId: user.id },
      });
      if (!spaces.ok) throw new Error("spaces not set");
      expect(event).toMatchObject({ entity: "cupo", entityId: spaces.capacityId, ip: IP });
      expect(event.detail).toEqual({
        placa: "TST123",
        color: "Rojo",
        marca: "Mazda",
        dentro: carsInside,
      });
      expect(motorcycle.status).toBe(201);
    });
  });
});

// Browsers may leave out Origin in a same-origin GET, and the check only covers
// the methods that change data (docs/modelo-amenazas.md, 7.4).
function getStays(app: Express, query: string, cookie?: string) {
  const req = request(app).get(`/api/estadias${query}`).set("X-Forwarded-For", IP);
  return cookie === undefined ? req : req.set("Cookie", cookie);
}

// Registers an entry at a given minute from now, without going through the route.
async function entryAt(
  db: Prisma.TransactionClient,
  input: { plate: string; vehicleType: VehicleType; brand?: string; userId: number },
  at: Date,
) {
  const result = await registerEntry(db, { ...input, color: "Gris", ip: IP, now: at });
  if (!result.ok) throw new Error("setup failed");
  return result.stayId;
}

describe("GET /api/estadias?estado=ACTIVA (FR-10, US-07)", () => {
  it("lists the vehicles inside of every user, newest first, as the 201 does", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const admin = await db.user.create({
        data: {
          name: "Administrador de rutas",
          email: "admin.rutas@example.com",
          passwordHash: "not-a-real-hash",
          role: "ADMINISTRATOR",
          mustChangePassword: false,
        },
      });
      const start = Date.now();
      const at = (minutes: number) => new Date(start + minutes * 60_000);
      const first = await entryAt(
        db,
        { plate: "TST101", vehicleType: "CAR", brand: "Mazda", userId: user.id },
        at(1),
      );
      const third = await entryAt(
        db,
        { plate: "TST10A", vehicleType: "MOTORCYCLE", userId: admin.id },
        at(3),
      );
      const second = await entryAt(
        db,
        { plate: "TST102", vehicleType: "CAR", brand: "Kia", userId: user.id },
        at(2),
      );
      const closed = await entryAt(
        db,
        { plate: "TST103", vehicleType: "CAR", userId: user.id },
        at(4),
      );
      await db.stay.update({
        where: { id: closed },
        data: { status: "CLOSED", exitTime: at(5), exitById: user.id },
      });
      const voided = await entryAt(
        db,
        { plate: "TST104", vehicleType: "CAR", userId: user.id },
        at(5),
      );
      await db.stay.update({
        where: { id: voided },
        data: { status: "VOIDED", voidedAt: at(6), voidedById: admin.id, voidReason: "Prueba" },
      });

      const response = await getStays(app, "?estado=ACTIVA", cookie);

      expect(response.status).toBe(200);
      // A development database may have other stays inside: only these are checked.
      const ids = [first, second, third, closed, voided];
      const ours = response.body.estadias.filter((stay: { id: number }) => ids.includes(stay.id));
      expect(ours).toEqual([
        {
          id: third,
          placa: "TST10A",
          tipoVehiculo: "MOTO",
          color: "Gris",
          marca: null,
          horaIngreso: at(3).toISOString(),
        },
        {
          id: second,
          placa: "TST102",
          tipoVehiculo: "CARRO",
          color: "Gris",
          marca: "Kia",
          horaIngreso: at(2).toISOString(),
        },
        {
          id: first,
          placa: "TST101",
          tipoVehiculo: "CARRO",
          color: "Gris",
          marca: "Mazda",
          horaIngreso: at(1).toISOString(),
        },
      ]);
    });
  });

  it("puts the newest stay first when two entered at the same instant", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const at = new Date(Date.now() + 60_000);
      const older = await entryAt(db, { plate: "TST111", vehicleType: "CAR", userId: user.id }, at);
      const newer = await entryAt(db, { plate: "TST112", vehicleType: "CAR", userId: user.id }, at);

      const response = await getStays(app, "?estado=ACTIVA", cookie);

      const ids = response.body.estadias
        .map((stay: { id: number }) => stay.id)
        .filter((id: number) => id === older || id === newer);
      expect(ids).toEqual([newer, older]);
    });
  });

  it.each([
    ["no cookie", undefined],
    ["an unknown token", "sesion=token-inventado"],
  ])("answers a list request with %s with 401 NO_AUTENTICADO", async (_case, cookie) => {
    await withApp(async (app, db) => {
      const { user } = await signedInOperator(db);
      await entryAt(db, { plate: "TST121", vehicleType: "CAR", userId: user.id }, new Date());

      const response = await getStays(app, "?estado=ACTIVA", cookie);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({
        error: { codigo: "NO_AUTENTICADO", mensaje: "No hay una sesión activa." },
      });
    });
  });
});

// An administrator with an active session. The rates come from signedInOperator.
async function signedInAdministrator(db: Prisma.TransactionClient) {
  const admin = await db.user.create({
    data: {
      name: "Administrador del historial",
      email: "admin.historial@example.com",
      passwordHash: "not-a-real-hash",
      role: "ADMINISTRATOR",
      mustChangePassword: false,
    },
  });
  await db.session.create({
    data: {
      userId: admin.id,
      tokenHash: hashSessionToken(ADMIN_TOKEN),
      ip: IP,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  return { admin, cookie: `sesion=${ADMIN_TOKEN}` };
}

const ADMIN_TOKEN = "token-de-prueba-del-historial-de-estadias-01";

// Registers the exit at a given time, with its receipt, without the route.
async function exitAt(db: Prisma.TransactionClient, stayId: number, userId: number, at: Date) {
  const result = await registerExit(db, { stayId, userId, ip: IP, now: at });
  if (!result.ok) throw new Error("setup failed");
  return db.receipt.findUniqueOrThrow({ where: { id: result.receiptId } });
}

// The ids of a history answer that belong to the given stays, in order. A
// development database may have other stays.
function idsAmong(body: { estadias: { id: number }[] }, ids: number[]) {
  return body.estadias.map((stay) => stay.id).filter((id) => ids.includes(id));
}

// The days of these tests are in 2030, after the rates of signedInOperator
// start, so registerEntry accepts them.
describe("GET /api/estadias?fecha= (FR-18, US-13)", () => {
  it("lists the stays that entered on a day in Bogotá, in every state", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const { admin } = await signedInAdministrator(db);
      // November 15 in Bogotá runs from 05:00 UTC to 05:00 UTC the next day.
      const before = await entryAt(
        db,
        { plate: "TSA001", vehicleType: "CAR", userId: user.id },
        new Date("2030-01-15T04:59:59.999Z"),
      );
      const closed = await entryAt(
        db,
        { plate: "TSA002", vehicleType: "CAR", brand: "Mazda", userId: user.id },
        new Date("2030-01-15T05:00:00.000Z"),
      );
      const receipt = await exitAt(db, closed, user.id, new Date("2030-01-15T05:30:00.000Z"));
      const voided = await entryAt(
        db,
        { plate: "TSA003", vehicleType: "CAR", userId: user.id },
        new Date("2030-01-15T12:00:00.000Z"),
      );
      await db.stay.update({
        where: { id: voided },
        data: {
          status: "VOIDED",
          voidedAt: new Date("2030-01-15T12:10:00.000Z"),
          voidedById: admin.id,
          voidReason: "Prueba",
        },
      });
      const inside = await entryAt(
        db,
        { plate: "TSA04A", vehicleType: "MOTORCYCLE", userId: user.id },
        new Date("2030-01-16T04:59:59.999Z"),
      );
      const after = await entryAt(
        db,
        { plate: "TSA005", vehicleType: "CAR", userId: user.id },
        new Date("2030-01-16T05:00:00.000Z"),
      );

      const response = await getStays(app, "?fecha=2030-01-15", cookie);

      expect(response.status).toBe(200);
      expect(idsAmong(response.body, [before, after])).toEqual([]);
      expect(response.body.estadias).toEqual([
        {
          id: inside,
          placa: "TSA04A",
          tipoVehiculo: "MOTO",
          color: "Gris",
          marca: null,
          horaIngreso: "2030-01-16T04:59:59.999Z",
          horaSalida: null,
          estado: "ACTIVA",
          comprobante: null,
          reemplazadaPor: null,
        },
        {
          id: voided,
          placa: "TSA003",
          tipoVehiculo: "CARRO",
          color: "Gris",
          marca: null,
          horaIngreso: "2030-01-15T12:00:00.000Z",
          horaSalida: null,
          estado: "ANULADA",
          comprobante: null,
          reemplazadaPor: null,
        },
        {
          id: closed,
          placa: "TSA002",
          tipoVehiculo: "CARRO",
          color: "Gris",
          marca: "Mazda",
          horaIngreso: "2030-01-15T05:00:00.000Z",
          horaSalida: "2030-01-15T05:30:00.000Z",
          estado: "CERRADA",
          comprobante: { consecutivo: receipt.number, total: receipt.total },
          reemplazadaPor: null,
        },
      ]);
    });
  });

  // Requirements, section 1.3, decision 5: both roles read the history.
  it("answers an administrator the same as an operator", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const admin = await signedInAdministrator(db);
      const stay = await entryAt(
        db,
        { plate: "TSA011", vehicleType: "CAR", userId: user.id },
        new Date("2030-01-20T15:00:00.000Z"),
      );

      const asOperator = await getStays(app, "?fecha=2030-01-20", cookie);
      const asAdministrator = await getStays(app, "?fecha=2030-01-20", admin.cookie);

      expect(asOperator.status).toBe(200);
      expect(asAdministrator.status).toBe(200);
      expect(asAdministrator.body).toEqual(asOperator.body);
      expect(idsAmong(asAdministrator.body, [stay])).toEqual([stay]);
    });
  });

  it.each([
    ["a day without leading zeros", "?fecha=2030-1-5"],
    ["a day that does not exist", "?fecha=2030-02-30"],
    ["a day in another format", "?fecha=15/01/2030"],
    ["a day with a time", "?fecha=2030-01-15T00:00"],
    ["an empty day", "?fecha="],
    ["the day twice", "?fecha=2030-01-15&fecha=2030-01-16"],
    ["an unknown field", "?fecha=2030-01-15&usuario=1"],
    ["an unknown field with estado", "?estado=ACTIVA&usuario=1"],
  ])("rejects a history request with %s with 400 ENTRADA_INVALIDA", async (_case, query) => {
    await withApp(async (app, db) => {
      const { cookie } = await signedInOperator(db);

      const response = await getStays(app, query, cookie);

      expect(response.status).toBe(400);
      expect(response.body.error.codigo).toBe("ENTRADA_INVALIDA");
    });
  });

  it("answers 401 before validating the day of a request without a session", async () => {
    await withApp(async (app) => {
      const response = await getStays(app, "?fecha=2030-02-30");

      expect(response.status).toBe(401);
      expect(response.body.error.codigo).toBe("NO_AUTENTICADO");
    });
  });
});

describe("GET /api/estadias?desde=&hasta= (FR-18, US-13)", () => {
  // Five stays around May 1 to 3, 2030, in Bogotá: one just before the first
  // day, three inside the range (the last one at 23:59:59.999 of May 3) and one
  // just after the last day.
  async function aroundMay(db: Prisma.TransactionClient, userId: number) {
    const at = (plate: string, time: string, vehicleType: VehicleType = "CAR") =>
      entryAt(db, { plate, vehicleType, userId }, new Date(time));
    const before = await at("TSF001", "2030-05-01T04:59:59.999Z");
    const first = await at("TSF002", "2030-05-01T05:00:00.000Z");
    const middle = await at("TSF03A", "2030-05-02T15:00:00.000Z", "MOTORCYCLE");
    const last = await at("TSF004", "2030-05-04T04:59:59.999Z");
    const after = await at("TSF005", "2030-05-04T05:00:00.000Z");
    return { before, first, middle, last, after, ids: [before, first, middle, last, after] };
  }

  it("lists the stays that entered from the first day to the last in Bogotá, both included", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const stays = await aroundMay(db, user.id);

      const response = await getStays(app, "?desde=2030-05-01&hasta=2030-05-03", cookie);

      expect(response.status).toBe(200);
      expect(response.body.hayMas).toBe(false);
      expect(idsAmong(response.body, stays.ids)).toEqual([stays.last, stays.middle, stays.first]);
    });
  });

  it("answers a range of one day the same as fecha", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const stays = await aroundMay(db, user.id);

      const range = await getStays(app, "?desde=2030-05-02&hasta=2030-05-02", cookie);
      const day = await getStays(app, "?fecha=2030-05-02", cookie);

      expect(range.status).toBe(200);
      expect(idsAmong(range.body, stays.ids)).toEqual([stays.middle]);
      expect(range.body).toEqual(day.body);
    });
  });

  // No maximum length: the 500 results bound the answer (NFR-14).
  it("accepts a range of more than a year", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const stays = await aroundMay(db, user.id);

      const response = await getStays(app, "?desde=2029-01-01&hasta=2030-12-31", cookie);

      expect(response.status).toBe(200);
      expect(idsAmong(response.body, stays.ids)).toEqual([
        stays.after,
        stays.last,
        stays.middle,
        stays.first,
        stays.before,
      ]);
    });
  });

  it.each([
    ["the plate", "?desde=2030-05-01&hasta=2030-05-04&placa=tsf00", ["after", "last", "first"]],
    ["the type", "?desde=2030-04-30&hasta=2030-05-03&tipoVehiculo=MOTO", ["middle"]],
    [
      "the plate and the type",
      "?desde=2030-05-02&hasta=2030-05-03&placa=F0&tipoVehiculo=CARRO",
      ["last"],
    ],
  ])("combines the range with %s", async (_case, query, expected) => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const stays = await aroundMay(db, user.id);

      const response = await getStays(app, query, cookie);

      expect(response.status).toBe(200);
      expect(idsAmong(response.body, stays.ids)).toEqual(
        expected.map((name) => stays[name as "before" | "first" | "middle" | "last" | "after"]),
      );
    });
  });

  it.each([
    ["only desde", "?desde=2030-05-01"],
    ["only hasta", "?hasta=2030-05-03"],
    ["only desde, with a plate", "?desde=2030-05-01&placa=TSF"],
    ["only hasta, with a plate", "?hasta=2030-05-03&placa=TSF"],
    ["desde after hasta", "?desde=2030-05-03&hasta=2030-05-01"],
    ["fecha and desde", "?fecha=2030-05-01&desde=2030-05-01"],
    ["fecha and hasta", "?fecha=2030-05-01&hasta=2030-05-01"],
    ["fecha and the whole range", "?fecha=2030-05-02&desde=2030-05-01&hasta=2030-05-03"],
    ["a desde that does not exist", "?desde=2030-02-30&hasta=2030-03-01"],
    ["a hasta that does not exist", "?desde=2030-05-01&hasta=2030-05-32"],
    ["a hasta without leading zeros", "?desde=2030-05-01&hasta=2030-5-3"],
    ["a hasta in another format", "?desde=2030-05-01&hasta=03/05/2030"],
    ["an empty hasta", "?desde=2030-05-01&hasta="],
    ["desde twice", "?desde=2030-05-01&desde=2030-05-02&hasta=2030-05-03"],
  ])("rejects a history request with %s with 400 ENTRADA_INVALIDA", async (_case, query) => {
    await withApp(async (app, db) => {
      const { cookie } = await signedInOperator(db);

      const response = await getStays(app, query, cookie);

      expect(response.status).toBe(400);
      expect(response.body.error.codigo).toBe("ENTRADA_INVALIDA");
    });
  });
});

describe("GET /api/estadias?estado= with the history filters (FR-18, US-13)", () => {
  // Four stays of June 3, 2030, one in each state, plus a voided one that never
  // left: active, closed, voided after its exit and voided while inside.
  async function fourStates(db: Prisma.TransactionClient, userId: number, adminId: number) {
    const at = (plate: string, time: string) =>
      entryAt(db, { plate, vehicleType: "CAR", userId }, new Date(time));
    const voidStay = (id: number, time: string) =>
      db.stay.update({
        where: { id },
        data: {
          status: "VOIDED",
          voidedAt: new Date(time),
          voidedById: adminId,
          voidReason: "Prueba",
        },
      });
    const closed = await at("TSG001", "2030-06-03T13:00:00.000Z");
    await exitAt(db, closed, userId, new Date("2030-06-03T14:00:00.000Z"));
    const voidedClosed = await at("TSG002", "2030-06-03T14:00:00.000Z");
    await exitAt(db, voidedClosed, userId, new Date("2030-06-03T15:00:00.000Z"));
    await voidStay(voidedClosed, "2030-06-03T15:10:00.000Z");
    const voidedInside = await at("TSG003", "2030-06-03T15:00:00.000Z");
    await voidStay(voidedInside, "2030-06-03T15:20:00.000Z");
    const active = await at("TSG004", "2030-06-03T16:00:00.000Z");
    return {
      active,
      closed,
      voidedClosed,
      voidedInside,
      ids: [active, closed, voidedClosed, voidedInside],
    };
  }

  it.each([
    ["ACTIVA", ["active"]],
    ["CERRADA", ["closed"]],
    ["ANULADA", ["voidedInside", "voidedClosed"]],
  ])("lists only the stays of a day with estado=%s, as history", async (estado, expected) => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const { admin } = await signedInAdministrator(db);
      const stays = await fourStates(db, user.id, admin.id);

      const response = await getStays(app, `?fecha=2030-06-03&estado=${estado}`, cookie);

      expect(response.status).toBe(200);
      expect(response.body.hayMas).toBe(false);
      expect(idsAmong(response.body, stays.ids)).toEqual(
        expected.map(
          (name) => stays[name as "active" | "closed" | "voidedClosed" | "voidedInside"],
        ),
      );
      expect(
        response.body.estadias.every((stay: { estado: string }) => stay.estado === estado),
      ).toBe(true);
    });
  });

  it("combines the state with a plate of every day and with a range", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const { admin } = await signedInAdministrator(db);
      const stays = await fourStates(db, user.id, admin.id);

      const byPlate = await getStays(app, "?placa=tsg00&estado=CERRADA", cookie);
      const byRange = await getStays(
        app,
        "?desde=2030-06-01&hasta=2030-06-03&estado=ANULADA&placa=TSG003",
        cookie,
      );

      expect(byPlate.status).toBe(200);
      expect(idsAmong(byPlate.body, stays.ids)).toEqual([stays.closed]);
      expect(byRange.status).toBe(200);
      expect(idsAmong(byRange.body, stays.ids)).toEqual([stays.voidedInside]);
    });
  });

  // FR-10: estado=ACTIVA alone is still the list of the vehicles inside.
  it("keeps estado=ACTIVA alone as the list of the vehicles inside", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const { admin } = await signedInAdministrator(db);
      const now = Date.now();
      const inside = await entryAt(
        db,
        { plate: "TSG104", vehicleType: "CAR", userId: user.id },
        new Date(now),
      );
      await fourStates(db, user.id, admin.id);

      const response = await getStays(app, "?estado=ACTIVA", cookie);

      expect(response.status).toBe(200);
      expect(Object.keys(response.body)).toEqual(["estadias"]);
      expect(response.body.estadias.find((stay: { id: number }) => stay.id === inside)).toEqual({
        id: inside,
        placa: "TSG104",
        tipoVehiculo: "CARRO",
        color: "Gris",
        marca: null,
        horaIngreso: new Date(now).toISOString(),
      });
    });
  });

  it.each([
    ["only estado=ANULADA", "?estado=ANULADA"],
    ["the state in lowercase", "?fecha=2030-06-03&estado=cerrada"],
    ["the internal state", "?fecha=2030-06-03&estado=CLOSED"],
    ["a state that does not exist", "?fecha=2030-06-03&estado=CORREGIDA"],
    ["an empty state", "?fecha=2030-06-03&estado="],
    ["the state twice", "?fecha=2030-06-03&estado=CERRADA&estado=ANULADA"],
  ])("rejects a history request with %s with 400 ENTRADA_INVALIDA", async (_case, query) => {
    await withApp(async (app, db) => {
      const { cookie } = await signedInOperator(db);

      const response = await getStays(app, query, cookie);

      expect(response.status).toBe(400);
      expect(response.body.error.codigo).toBe("ENTRADA_INVALIDA");
    });
  });
});

describe("GET /api/estadias?operador= (FR-18, US-13, requirements 1.3)", () => {
  // Four stays of July 8, 2030: the operator who signs in (A), a second operator
  // (B) and the administrator, who also operates (decision 1), entering and
  // registering exits.
  async function shift(db: Prisma.TransactionClient) {
    const { user: a, cookie } = await signedInOperator(db);
    const { admin, cookie: adminCookie } = await signedInAdministrator(db);
    const b = await db.user.create({
      data: {
        name: "Segundo operador",
        email: "operador.b.historial@example.com",
        passwordHash: "not-a-real-hash",
        role: "OPERATOR",
        mustChangePassword: false,
      },
    });
    const at = (plate: string, userId: number, time: string) =>
      entryAt(db, { plate, vehicleType: "CAR", userId }, new Date(time));
    // A lets it in and B lets it out.
    const aThenB = await at("TSH001", a.id, "2030-07-08T13:00:00.000Z");
    await exitAt(db, aThenB, b.id, new Date("2030-07-08T14:00:00.000Z"));
    // B lets it in, and it is still inside.
    const b2 = await at("TSH002", b.id, "2030-07-08T14:00:00.000Z");
    // A lets it in and out.
    const onlyA = await at("TSH003", a.id, "2030-07-08T15:00:00.000Z");
    await exitAt(db, onlyA, a.id, new Date("2030-07-08T15:30:00.000Z"));
    // The administrator lets it in.
    const byAdmin = await at("TSH004", admin.id, "2030-07-08T16:00:00.000Z");
    return {
      a,
      b,
      admin,
      cookie,
      adminCookie,
      stays: { aThenB, b: b2, onlyA, byAdmin },
      ids: [aThenB, b2, onlyA, byAdmin],
    };
  }

  it("lists the stays whose entry or exit the account registered", async () => {
    await withApp(async (app, db) => {
      const { a, b, admin, adminCookie, stays, ids } = await shift(db);

      const byA = await getStays(app, `?fecha=2030-07-08&operador=${a.id}`, adminCookie);
      const byB = await getStays(app, `?fecha=2030-07-08&operador=${b.id}`, adminCookie);
      const byAdmin = await getStays(app, `?fecha=2030-07-08&operador=${admin.id}`, adminCookie);

      expect(byA.status).toBe(200);
      expect(idsAmong(byA.body, ids)).toEqual([stays.onlyA, stays.aThenB]);
      expect(byB.status).toBe(200);
      expect(idsAmong(byB.body, ids)).toEqual([stays.b, stays.aThenB]);
      expect(byAdmin.status).toBe(200);
      expect(idsAmong(byAdmin.body, ids)).toEqual([stays.byAdmin]);
    });
  });

  it("combines the operator with the state, the plate and a range", async () => {
    await withApp(async (app, db) => {
      const { b, adminCookie, stays, ids } = await shift(db);

      const inside = await getStays(
        app,
        `?fecha=2030-07-08&operador=${b.id}&estado=ACTIVA`,
        adminCookie,
      );
      const byPlate = await getStays(
        app,
        `?desde=2030-07-01&hasta=2030-07-31&operador=${b.id}&placa=TSH001`,
        adminCookie,
      );

      expect(idsAmong(inside.body, ids)).toEqual([stays.b]);
      expect(idsAmong(byPlate.body, ids)).toEqual([stays.aThenB]);
    });
  });

  it("answers 200 with no stays for an account that does not exist", async () => {
    await withApp(async (app, db) => {
      const { adminCookie } = await shift(db);

      const response = await getStays(app, "?fecha=2030-07-08&operador=2147483647", adminCookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ estadias: [], hayMas: false });
    });
  });

  // Requirements 1.3, decision 5, and A-53: only an administrator filters by
  // operator, so the history of an operator never depends on other accounts.
  it.each([
    ["an account", (id: number) => `?fecha=2030-07-08&operador=${id}`],
    ["an invalid value", () => "?fecha=2030-07-08&operador=abc"],
    ["no other filter", (id: number) => `?operador=${id}`],
  ])(
    "answers an operator who filters by %s 403, before validating, and logs ACCESO_DENEGADO",
    async (_case, query) => {
      await withApp(async (app, db) => {
        const { a, b, cookie } = await shift(db);

        const response = await getStays(app, query(b.id), cookie);

        expect(response.status).toBe(403);
        expect(response.body).toEqual({
          error: { codigo: "ACCESO_DENEGADO", mensaje: "No tienes permiso para esta acción." },
        });
        const denied = await db.auditEvent.findFirstOrThrow({
          where: { action: "ACCESS_DENIED", userId: a.id },
        });
        expect(denied.ip).toBe(IP);
        expect(denied.detail).toEqual({ metodo: "GET", ruta: "/api/estadias" });
      });
    },
  );

  it("answers 401 before the 403 of the operator filter, and logs nothing", async () => {
    await withApp(async (app, db) => {
      const { b } = await shift(db);
      const before = await db.auditEvent.count({ where: { action: "ACCESS_DENIED" } });

      const response = await getStays(app, `?fecha=2030-07-08&operador=${b.id}`);

      expect(response.status).toBe(401);
      expect(await db.auditEvent.count({ where: { action: "ACCESS_DENIED" } })).toBe(before);
    });
  });

  it.each([
    ["zero", "?fecha=2030-07-08&operador=0"],
    ["a negative id", "?fecha=2030-07-08&operador=-1"],
    ["a leading zero", "?fecha=2030-07-08&operador=01"],
    ["a decimal", "?fecha=2030-07-08&operador=1.5"],
    ["letters", "?fecha=2030-07-08&operador=abc"],
    ["an id that does not fit in INTEGER", "?fecha=2030-07-08&operador=2147483648"],
    ["an empty id", "?fecha=2030-07-08&operador="],
    ["the operator twice", "?fecha=2030-07-08&operador=1&operador=2"],
    ["only the operator", "?operador=1"],
    ["the operator with estado=ACTIVA alone", "?estado=ACTIVA&operador=1"],
  ])(
    "rejects an administrator's request with %s with 400 ENTRADA_INVALIDA",
    async (_case, query) => {
      await withApp(async (app, db) => {
        const { adminCookie } = await shift(db);

        const response = await getStays(app, query, adminCookie);

        expect(response.status).toBe(400);
        expect(response.body.error.codigo).toBe("ENTRADA_INVALIDA");
      });
    },
  );
});

describe("GET /api/estadias corrected stays (BR-17, FR-18)", () => {
  it("says which stay replaced a corrected one, and null for the others", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const { admin } = await signedInAdministrator(db);
      const wrong = await entryAt(
        db,
        { plate: "TSJ128", vehicleType: "CAR", userId: user.id },
        new Date("2030-08-12T13:00:00.000Z"),
      );
      const voided = await entryAt(
        db,
        { plate: "TSJ200", vehicleType: "CAR", userId: user.id },
        new Date("2030-08-12T14:00:00.000Z"),
      );
      await db.stay.update({
        where: { id: voided },
        data: {
          status: "VOIDED",
          voidedAt: new Date("2030-08-12T14:10:00.000Z"),
          voidedById: admin.id,
          voidReason: "Prueba",
        },
      });
      const corrected = await correctStay(db, {
        stayId: wrong,
        plate: "TSJ123",
        vehicleType: "CAR",
        color: "Gris",
        reason: "Placa mal digitada",
        userId: admin.id,
        ip: IP,
        now: new Date("2030-08-12T15:00:00.000Z"),
      });
      if (!corrected.ok) throw new Error("setup failed");
      const ids = [wrong, voided, corrected.stayId];

      const day = await getStays(app, "?fecha=2030-08-12", cookie);
      const voidedOnly = await getStays(app, "?fecha=2030-08-12&estado=ANULADA", cookie);

      const replacedBy = (body: { estadias: { id: number; reemplazadaPor: number | null }[] }) =>
        body.estadias
          .filter((stay) => ids.includes(stay.id))
          .map((stay) => [stay.id, stay.reemplazadaPor]);
      // The replacement keeps the entry time, so it goes first: same time, newer id.
      expect(replacedBy(day.body)).toEqual([
        [voided, null],
        [corrected.stayId, null],
        [wrong, corrected.stayId],
      ]);
      expect(replacedBy(voidedOnly.body)).toEqual([
        [voided, null],
        [wrong, corrected.stayId],
      ]);
    });
  });
});

describe("GET /api/estadias?placa= and tipoVehiculo= (FR-11, FR-18, US-13)", () => {
  // Three stays on three days, and the same plate in and out twice.
  async function threeDays(db: Prisma.TransactionClient, userId: number) {
    const car = await entryAt(
      db,
      { plate: "TSB101", vehicleType: "CAR", userId },
      new Date("2030-02-01T15:00:00.000Z"),
    );
    const motorcycle = await entryAt(
      db,
      { plate: "TSB10A", vehicleType: "MOTORCYCLE", userId },
      new Date("2030-02-02T15:00:00.000Z"),
    );
    const other = await entryAt(
      db,
      { plate: "TSC777", vehicleType: "CAR", userId },
      new Date("2030-02-03T15:00:00.000Z"),
    );
    return { car, motorcycle, other, ids: [car, motorcycle, other] };
  }

  it.each([
    ["the whole plate as typed", "tsb-101", ["car"]],
    ["part of the plate with a space", "sb 10", ["motorcycle", "car"]],
    ["the end of a motorcycle plate", "10a", ["motorcycle"]],
    ["a plate that is not there", "TSZ", []],
  ])("searches every day by %s", async (_case, placa, expected) => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const stays = await threeDays(db, user.id);

      const response = await getStays(app, `?placa=${encodeURIComponent(placa)}`, cookie);

      expect(response.status).toBe(200);
      expect(idsAmong(response.body, stays.ids)).toEqual(
        expected.map((name) => stays[name as "car" | "motorcycle"]),
      );
    });
  });

  it.each([
    ["the day and the plate", "?fecha=2030-02-02&placa=tsb", ["motorcycle"]],
    ["the day and the type", "?fecha=2030-02-02&tipoVehiculo=CARRO", []],
    ["the plate and the type", "?placa=tsb&tipoVehiculo=CARRO", ["car"]],
    ["the plate and the motorcycles", "?placa=ts&tipoVehiculo=MOTO", ["motorcycle"]],
  ])("combines %s", async (_case, query, expected) => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const stays = await threeDays(db, user.id);

      const response = await getStays(app, query, cookie);

      expect(response.status).toBe(200);
      expect(idsAmong(response.body, stays.ids)).toEqual(
        expected.map((name) => stays[name as "car" | "motorcycle"]),
      );
    });
  });

  it("finds a bicycle by its code as typed, and filters the bicycles (BR-20)", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      await setBicycleRate(db, user.id);
      const stays = await threeDays(db, user.id);
      const bicycle = await entryAt(
        db,
        { plate: "", vehicleType: "BICYCLE", userId: user.id },
        new Date("2030-02-02T16:00:00.000Z"),
      );
      const code = (await db.stay.findUniqueOrThrow({ where: { id: bicycle } })).plate;
      const ids = [...stays.ids, bicycle];

      const byCode = await getStays(
        app,
        `?placa=${encodeURIComponent(`b-${code.slice(1)}`)}`,
        cookie,
      );
      const bicycles = await getStays(app, "?fecha=2030-02-02&tipoVehiculo=BICICLETA", cookie);

      expect(byCode.status).toBe(200);
      expect(idsAmong(byCode.body, ids)).toEqual([bicycle]);
      expect(bicycles.status).toBe(200);
      expect(idsAmong(bicycles.body, ids)).toEqual([bicycle]);
      expect(bicycles.body.estadias[0]).toMatchObject({ placa: code, tipoVehiculo: "BICICLETA" });
    });
  });

  it("finds the closed and the active stays of a plate", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      const first = await entryAt(
        db,
        { plate: "TSD100", vehicleType: "CAR", userId: user.id },
        new Date("2030-03-01T15:00:00.000Z"),
      );
      await exitAt(db, first, user.id, new Date("2030-03-01T16:00:00.000Z"));
      const again = await entryAt(
        db,
        { plate: "TSD100", vehicleType: "CAR", userId: user.id },
        new Date("2030-03-05T15:00:00.000Z"),
      );

      const response = await getStays(app, "?placa=TSD100", cookie);

      const ours = response.body.estadias.filter(
        (stay: { placa: string }) => stay.placa === "TSD100",
      );
      expect(ours.map((stay: { id: number; estado: string }) => [stay.id, stay.estado])).toEqual([
        [again, "ACTIVA"],
        [first, "CERRADA"],
      ]);
    });
  });

  it.each([
    ["an empty plate", "?placa="],
    ["a plate of only spaces and hyphens", "?placa=%20-%20"],
    ["seven characters", "?placa=TSB1234"],
    ["a percent sign", "?placa=TS%25"],
    ["an underscore", "?placa=TS_1"],
    ["the plate twice", "?placa=TSB&placa=TSC"],
    ["a type in lowercase", "?placa=TSB&tipoVehiculo=carro"],
    ["the internal type", "?placa=TSB&tipoVehiculo=CAR"],
    ["a type that does not exist yet", "?placa=TSB&tipoVehiculo=BUS"],
    ["only the type", "?tipoVehiculo=CARRO"],
  ])("rejects a history request with %s with 400 ENTRADA_INVALIDA", async (_case, query) => {
    await withApp(async (app, db) => {
      const { cookie } = await signedInOperator(db);

      const response = await getStays(app, query, cookie);

      expect(response.status).toBe(400);
      expect(response.body.error.codigo).toBe("ENTRADA_INVALIDA");
    });
  });
});

describe("GET /api/estadias history limit (NFR-14)", () => {
  it("brings the 500 most recent stays and says whether there are more", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await signedInOperator(db);
      // One stay through the service, to copy its rate and grace period.
      const first = await entryAt(
        db,
        { plate: "TSE000", vehicleType: "CAR", userId: user.id },
        new Date("2030-04-10T05:00:00.000Z"),
      );
      const model = await db.stay.findUniqueOrThrow({ where: { id: first } });
      // 499 more, one second apart, the newest last: TSE001 to TSE499.
      await db.stay.createMany({
        data: Array.from({ length: 499 }, (_, index) => ({
          plate: `TSE${String(index + 1).padStart(3, "0")}`,
          vehicleType: model.vehicleType,
          color: "Gris",
          entryById: user.id,
          rateId: model.rateId,
          gracePeriodId: model.gracePeriodId,
          periodCapId: model.periodCapId,
          entryTime: new Date(model.entryTime.getTime() + (index + 1) * 1000),
        })),
      });

      const exactly = await getStays(app, "?fecha=2030-04-10", cookie);

      expect(exactly.body.estadias).toHaveLength(500);
      expect(exactly.body.hayMas).toBe(false);

      // The 501st is the newest, so the oldest one is left out.
      await entryAt(
        db,
        { plate: "TSE500", vehicleType: "CAR", userId: user.id },
        new Date("2030-04-10T06:00:00.000Z"),
      );

      const more = await getStays(app, "?fecha=2030-04-10", cookie);

      expect(more.body.estadias).toHaveLength(500);
      expect(more.body.hayMas).toBe(true);
      expect(more.body.estadias[0].placa).toBe("TSE500");
      expect(more.body.estadias[499].placa).toBe("TSE001");
    });
  });
});

describe("GET /api/estadias query validation (NFR-06)", () => {
  it.each([
    ["no estado", ""],
    ["estado=CERRADA", "?estado=CERRADA"],
    ["the state in lowercase", "?estado=activa"],
    ["the internal state", "?estado=ACTIVE"],
    ["estado twice", "?estado=ACTIVA&estado=ACTIVA"],
  ])("rejects a list request with %s with 400 ENTRADA_INVALIDA", async (_case, query) => {
    await withApp(async (app, db) => {
      const { cookie } = await signedInOperator(db);

      const response = await getStays(app, query, cookie);

      expect(response.status).toBe(400);
      expect(response.body.error.codigo).toBe("ENTRADA_INVALIDA");
    });
  });

  it("answers 401 before validating the query of a request without a session", async () => {
    await withApp(async (app) => {
      const response = await getStays(app, "");

      expect(response.status).toBe(401);
      expect(response.body.error.codigo).toBe("NO_AUTENTICADO");
    });
  });
});
