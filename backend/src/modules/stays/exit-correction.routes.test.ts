// Tests of POST /api/estadias/{id}/correccion-salida (stays.routes.ts). They live
// apart from stays.routes.test.ts so each file stays readable.
import type { Express } from "express";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../app.js";
import { config } from "../../config.js";
import { createPrismaClient } from "../../db.js";
import type { Prisma, PrismaClient, Role } from "../../generated/prisma/client.js";
import { closeCurrentVersions } from "../../versions.test-helper.js";
import { hashSessionToken } from "../accounts/session-token.js";
import { setGracePeriod, setRate } from "../rates/rate-settings.js";
import { registerEntry } from "./entry.service.js";
import { registerExit } from "./exit.service.js";

const prisma = createPrismaClient(config.databaseUrl);

afterAll(async () => {
  await prisma.$disconnect();
});

class Rollback extends Error {}

const ORIGIN = "https://rolopark.com";
const IP = "198.51.100.48";
const TOKEN = "token-de-prueba-de-la-ruta-de-salidas-0001";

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

function minutesFromNow(minutes: number): Date {
  return new Date(Date.now() + minutes * 60 * 1000);
}

// The car SAL123 entered 50 minutes ago and the motorcycle SAL12A 30 minutes ago;
// 10 minutes ago the motorcycle left, but its exit was registered to the car:
// 40 minutes at $230, $9.200.
const CAR_ENTRY = minutesFromNow(-50);
const MOTORCYCLE_ENTRY = minutesFromNow(-30);
const EXIT = minutesFromNow(-10);

// A user with an active session of the given role, the operator who registered
// the entries and the exit, the production rates and grace period, and the wrong
// exit. The SAL plates are only for these tests.
async function setUp(db: Prisma.TransactionClient, role: Role) {
  const user = await db.user.create({
    data: {
      name: "Usuario de la corrección de salidas",
      email: "usuario.salidas@example.com",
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
      expiresAt: minutesFromNow(60),
    },
  });
  const operator = await db.user.create({
    data: {
      name: "Operador de las salidas",
      email: "operador.ruta.salidas@example.com",
      passwordHash: "not-a-real-hash",
      role: "OPERATOR",
      mustChangePassword: false,
    },
  });
  const ratesFrom = minutesFromNow(-60);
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
  const grace = await setGracePeriod(db, { minutes: 5, createdById: user.id, now: ratesFrom });
  if (!car.ok || !motorcycle.ok || !grace.ok) throw new Error("setup failed");
  const enter = async (plate: string, vehicleType: "CAR" | "MOTORCYCLE", now: Date) => {
    const entry = await registerEntry(db, {
      plate,
      vehicleType,
      color: "Azul",
      userId: operator.id,
      ip: IP,
      now,
    });
    if (!entry.ok) throw new Error("setup failed");
    return entry.stayId;
  };
  const wrongId = await enter("SAL123", "CAR", CAR_ENTRY);
  const leftId = await enter("SAL12A", "MOTORCYCLE", MOTORCYCLE_ENTRY);
  const exit = await registerExit(db, { stayId: wrongId, userId: operator.id, ip: IP, now: EXIT });
  if (!exit.ok) throw new Error("setup failed");
  const receipt = await db.receipt.findUniqueOrThrow({ where: { id: exit.receiptId } });
  return { user, operator, wrongId, leftId, receipt, enter, cookie: `sesion=${TOKEN}` };
}

// Nginx sends the client's IP in X-Forwarded-For (arquitectura 6.3).
function postExitCorrection(app: Express, id: number | string, cookie: string, body: object) {
  return request(app)
    .post(`/api/estadias/${id}/correccion-salida`)
    .set("Origin", ORIGIN)
    .set("X-Forwarded-For", IP)
    .set("Cookie", cookie)
    .send(body);
}

const REASON = "La salida era de la moto";

async function unchanged(db: Prisma.TransactionClient, wrongId: number, leftId: number) {
  expect((await db.stay.findUniqueOrThrow({ where: { id: wrongId } })).status).toBe("CLOSED");
  expect((await db.stay.findUniqueOrThrow({ where: { id: leftId } })).status).toBe("ACTIVE");
  expect(await db.stay.count({ where: { replacesId: wrongId } })).toBe(0);
  expect(await db.auditEvent.count({ where: { action: "STAY_CORRECTED", ip: IP } })).toBe(0);
}

describe("POST /api/estadias/{id}/correccion-salida (FR-22, BR-17, ADR 0008)", () => {
  it("corrects the exit and answers 201 with the new receipt, the stay replaced and the voided receipt", async () => {
    await withApp(async (app, db) => {
      const { user, operator, wrongId, leftId, receipt, cookie } = await setUp(db, "ADMINISTRATOR");

      const response = await postExitCorrection(app, wrongId, cookie, {
        estadiaSalida: leftId,
        motivo: `  ${REASON}  `,
      });

      expect(response.status).toBe(201);
      // 20 minutes at $161 = $3.220, rounded down to $3.200 (BR-07).
      expect(response.body).toEqual({
        consecutivo: expect.any(Number),
        estadiaId: leftId,
        placa: "SAL12A",
        tipoVehiculo: "MOTO",
        horaIngreso: MOTORCYCLE_ENTRY.toISOString(),
        horaSalida: EXIT.toISOString(),
        minutosCompletos: 20,
        valorMinuto: 161,
        topePeriodo: null,
        subtotal: 3_220,
        descuentoTope: 0,
        ajusteRedondeo: 20,
        total: 3_200,
        reemplazaA: wrongId,
        comprobanteAnulado: { consecutivo: receipt.number, total: 9_200 },
      });
      expect(response.body.consecutivo).toBeGreaterThan(receipt.number);
      const voided = await db.stay.findUniqueOrThrow({ where: { id: wrongId } });
      expect(voided).toMatchObject({ status: "VOIDED", voidReason: REASON, voidedById: user.id });
      const replacement = await db.stay.findFirstOrThrow({ where: { replacesId: wrongId } });
      expect(replacement).toMatchObject({ plate: "SAL123", status: "ACTIVE" });
      const left = await db.stay.findUniqueOrThrow({ where: { id: leftId } });
      expect(left).toMatchObject({ status: "CLOSED", exitTime: EXIT, exitById: operator.id });
      const event = await db.auditEvent.findFirstOrThrow({
        where: { action: "STAY_CORRECTED", ip: IP },
      });
      expect(event).toMatchObject({
        userId: user.id,
        entityId: replacement.id,
        detail: { estadia_cerrada: leftId },
      });
    });
  });

  it("answers 400 ENTRADA_INVALIDA to an invalid body or the same stay, and changes nothing", async () => {
    await withApp(async (app, db) => {
      const { wrongId, leftId, cookie } = await setUp(db, "ADMINISTRATOR");
      const bodies = [
        { estadiaSalida: wrongId, motivo: REASON },
        { estadiaSalida: leftId, motivo: "   " },
        { estadiaSalida: leftId, motivo: "x".repeat(201) },
        { estadiaSalida: leftId },
        { estadiaSalida: String(leftId), motivo: REASON },
        { estadiaSalida: 0, motivo: REASON },
        { estadiaSalida: 2_147_483_648, motivo: REASON },
        { estadiaSalida: leftId, motivo: REASON, horaSalida: EXIT.toISOString() },
      ];

      const responses = [];
      for (const body of bodies)
        responses.push(await postExitCorrection(app, wrongId, cookie, body));
      const badId = await postExitCorrection(app, "abc", cookie, {
        estadiaSalida: leftId,
        motivo: REASON,
      });

      for (const response of [...responses, badId]) {
        expect(response.status).toBe(400);
        expect(response.body).toEqual({
          error: { codigo: "ENTRADA_INVALIDA", mensaje: "Los datos enviados no son válidos." },
        });
      }
      await unchanged(db, wrongId, leftId);
    });
  });

  it("answers 400 INGRESO_POSTERIOR to a vehicle that entered after that exit", async () => {
    await withApp(async (app, db) => {
      const { wrongId, leftId, enter, cookie } = await setUp(db, "ADMINISTRATOR");
      const later = await enter("SAL13A", "MOTORCYCLE", minutesFromNow(-5));

      const response = await postExitCorrection(app, wrongId, cookie, {
        estadiaSalida: later,
        motivo: REASON,
      });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: {
          codigo: "INGRESO_POSTERIOR",
          mensaje: "El vehículo elegido entró después de esa salida: no pudo ser el que salió.",
        },
      });
      await unchanged(db, wrongId, leftId);
    });
  });

  it("answers 404 for a stay that does not exist, on either side", async () => {
    await withApp(async (app, db) => {
      const { wrongId, leftId, cookie } = await setUp(db, "ADMINISTRATOR");

      const missingWrong = await postExitCorrection(app, 2_000_000_000, cookie, {
        estadiaSalida: leftId,
        motivo: REASON,
      });
      const missingLeft = await postExitCorrection(app, wrongId, cookie, {
        estadiaSalida: 2_000_000_000,
        motivo: REASON,
      });

      for (const response of [missingWrong, missingLeft]) {
        expect(response.status).toBe(404);
        expect(response.body).toEqual({
          error: { codigo: "NO_ENCONTRADO", mensaje: "La estadía no existe." },
        });
      }
      await unchanged(db, wrongId, leftId);
    });
  });

  it("answers 409 ESTADIA_CAMBIADA when a stay is not as it should be, and 409 PLACA_ACTIVA", async () => {
    await withApp(async (app, db) => {
      const { wrongId, leftId, enter, cookie } = await setUp(db, "ADMINISTRATOR");
      // The motorcycle chosen as the one that left, sent as the one closed by mistake.
      const changed = await postExitCorrection(app, leftId, cookie, {
        estadiaSalida: wrongId,
        motivo: REASON,
      });
      // The car was found inside and registered again.
      await enter("SAL123", "CAR", minutesFromNow(-2));
      const plate = await postExitCorrection(app, wrongId, cookie, {
        estadiaSalida: leftId,
        motivo: REASON,
      });

      expect(changed.status).toBe(409);
      expect(changed.body).toEqual({
        error: {
          codigo: "ESTADIA_CAMBIADA",
          mensaje:
            "Una de las estadías cambió mientras tanto: puede que ya se haya registrado una salida, anulado o corregido. Revísalas y vuelve a intentarlo.",
        },
      });
      expect(plate.status).toBe(409);
      expect(plate.body).toEqual({
        error: {
          codigo: "PLACA_ACTIVA",
          mensaje: "La placa del vehículo que sigue dentro ya tiene otra estadía activa.",
        },
      });
      await unchanged(db, wrongId, leftId);
    });
  });

  it("answers an operator 403, before validating, logs ACCESO_DENEGADO and changes nothing", async () => {
    await withApp(async (app, db) => {
      const { user, wrongId, leftId, cookie } = await setUp(db, "OPERATOR");

      const response = await postExitCorrection(app, wrongId, cookie, { horaSalida: "x" });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        error: { codigo: "ACCESO_DENEGADO", mensaje: "No tienes permiso para esta acción." },
      });
      const denied = await db.auditEvent.findFirstOrThrow({
        where: { action: "ACCESS_DENIED", userId: user.id },
      });
      expect(denied.detail).toEqual({
        metodo: "POST",
        ruta: `/api/estadias/${wrongId}/correccion-salida`,
      });
      await unchanged(db, wrongId, leftId);
    });
  });

  it("answers 401 without a session and 403 ORIGEN_NO_PERMITIDO without Origin", async () => {
    await withApp(async (app, db) => {
      const { wrongId, leftId } = await setUp(db, "ADMINISTRATOR");
      const body = { estadiaSalida: leftId, motivo: REASON };

      const noSession = await request(app)
        .post(`/api/estadias/${wrongId}/correccion-salida`)
        .set("Origin", ORIGIN)
        .send(body);
      const noOrigin = await request(app)
        .post(`/api/estadias/${wrongId}/correccion-salida`)
        .set("Cookie", `sesion=${TOKEN}`)
        .send(body);

      expect(noSession.status).toBe(401);
      expect(noSession.body.error.codigo).toBe("NO_AUTENTICADO");
      expect(noOrigin.status).toBe(403);
      expect(noOrigin.body.error.codigo).toBe("ORIGEN_NO_PERMITIDO");
      await unchanged(db, wrongId, leftId);
    });
  });
});
