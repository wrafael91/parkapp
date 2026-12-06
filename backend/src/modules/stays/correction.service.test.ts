import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { config } from "../../config.js";
import { createPrismaClient } from "../../db.js";
import type { Prisma, VehicleType } from "../../generated/prisma/client.js";
import { lockVehicleType, setCapacity } from "../capacity/capacity.js";
import { setPeriodCap } from "../rates/period-cap.js";
import { setGracePeriod, setRate } from "../rates/rate-settings.js";
import { closeCurrentVersions } from "../../versions.test-helper.js";
import { correctStay } from "./correction.service.js";
import { registerEntry } from "./entry.service.js";
import { registerExit } from "./exit.service.js";
import { voidStay } from "./void.service.js";

const prisma = createPrismaClient(config.databaseUrl);

afterAll(async () => {
  await prisma.$disconnect();
});

class Rollback extends Error {}

// Runs a test as parkapp_app, the role the API uses on the server, and always
// rolls back (S2-19).
async function asApp(test: (db: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
        await closeCurrentVersions(tx);
        await test(tx);
        throw new Rollback();
      },
      { timeout: 15_000 },
    );
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

const RATES_FROM = new Date("2026-11-07T12:00:00.000Z");
const ENTRY = new Date("2026-11-09T13:02:00.000Z");
const CORRECTED_AT = new Date("2026-11-09T15:00:00.000Z");
const IP = "203.0.113.47";

interface SetUp {
  operatorId: number;
  administratorId: number;
}

// An operator who registers the entries, an administrator who corrects them, and
// the production rates and grace period ($230, $161 and 5 minutes). The COR plates
// are only for these tests, so a stay left active in the development database (the
// same one the tests use) does not get in the way.
async function setUp(
  db: Prisma.TransactionClient,
  options: { motorcycleRateFrom?: Date } = {},
): Promise<SetUp> {
  const operator = await db.user.create({
    data: {
      name: "Operador de ingresos",
      email: "operador.correcciones@example.com",
      passwordHash: "not-a-real-hash",
      role: "OPERATOR",
    },
  });
  const administrator = await db.user.create({
    data: {
      name: "Administrador de correcciones",
      email: "admin.correcciones@example.com",
      passwordHash: "not-a-real-hash",
      role: "ADMINISTRATOR",
    },
  });
  const car = await setRate(db, {
    vehicleType: "CAR",
    valuePerMinute: 230,
    createdById: administrator.id,
    now: RATES_FROM,
  });
  const motorcycle = await setRate(db, {
    vehicleType: "MOTORCYCLE",
    valuePerMinute: 161,
    createdById: administrator.id,
    now: options.motorcycleRateFrom ?? RATES_FROM,
  });
  const grace = await setGracePeriod(db, {
    minutes: 5,
    createdById: administrator.id,
    now: RATES_FROM,
  });
  if (!car.ok || !motorcycle.ok || !grace.ok) throw new Error("setup failed");
  return { operatorId: operator.id, administratorId: administrator.id };
}

async function enter(
  db: Prisma.TransactionClient,
  setup: SetUp,
  plate: string,
  vehicleType: VehicleType = "CAR",
  brand?: string,
): Promise<number> {
  const result = await registerEntry(db, {
    plate,
    vehicleType,
    color: "Azul",
    brand,
    userId: setup.operatorId,
    ip: IP,
    now: ENTRY,
  });
  if (!result.ok) throw new Error(`entry failed: ${result.reason}`);
  return result.stayId;
}

function correct(
  db: Prisma.TransactionClient,
  setup: SetUp,
  stayId: number,
  changes: { plate?: string; vehicleType?: VehicleType; color?: string; brand?: string | null },
) {
  return correctStay(db, {
    stayId,
    plate: changes.plate ?? "COR128",
    vehicleType: changes.vehicleType ?? "CAR",
    color: changes.color ?? "Azul",
    brand: changes.brand,
    reason: "Placa mal digitada",
    userId: setup.administratorId,
    ip: IP,
    now: CORRECTED_AT,
  });
}

async function correctionEvents(db: Prisma.TransactionClient): Promise<number> {
  return db.auditEvent.count({ where: { action: "STAY_CORRECTED", ip: IP } });
}

describe("correctStay (FR-21, BR-17)", () => {
  it("voids the stay with the reason, the administrator and the server time (BR-12, BR-16)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enter(db, setup, "COR128");

      const result = await correct(db, setup, stayId, { plate: "COR123" });

      expect(result).toMatchObject({ ok: true });
      const voided = await db.stay.findUniqueOrThrow({ where: { id: stayId } });
      expect(voided).toMatchObject({
        plate: "COR128",
        status: "VOIDED",
        voidedAt: CORRECTED_AT,
        voidedById: setup.administratorId,
        voidReason: "Placa mal digitada",
        exitTime: null,
      });
    });
  });

  it("creates an active replacement with the corrected plate and the entry time of the voided stay (RI-19)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enter(db, setup, "COR128");
      const original = await db.stay.findUniqueOrThrow({ where: { id: stayId } });
      const cap = await setPeriodCap(db, {
        hours: 12,
        value: 11_000,
        now: new Date("2026-11-09T14:00:00.000Z"),
        changedBy: { userId: setup.administratorId, ip: IP },
      });
      if (!cap.ok) throw new Error("setup failed");

      const result = await correct(db, setup, stayId, { plate: "cor-123", brand: " Kia " });

      if (!result.ok) throw new Error(result.reason);
      const replacement = await db.stay.findUniqueOrThrow({ where: { id: result.stayId } });
      expect(replacement).toMatchObject({
        plate: "COR123",
        vehicleType: "CAR",
        color: "Azul",
        brand: "Kia",
        status: "ACTIVE",
        entryTime: ENTRY,
        entryById: setup.operatorId,
        rateId: original.rateId,
        gracePeriodId: original.gracePeriodId,
        periodCapId: null,
        replacesId: stayId,
      });
    });
  });

  it("corrects only the color or the brand and keeps the plate (RI-02)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enter(db, setup, "COR123", "CAR", "Kia");

      const result = await correct(db, setup, stayId, {
        plate: "COR123",
        color: "Rojo",
        brand: null,
      });

      if (!result.ok) throw new Error(result.reason);
      const replacement = await db.stay.findUniqueOrThrow({ where: { id: result.stayId } });
      expect(replacement).toMatchObject({ plate: "COR123", color: "Rojo", brand: null });
      expect(await db.stay.count({ where: { plate: "COR123", status: "ACTIVE" } })).toBe(1);
    });
  });

  it("records ESTADIA_CORREGIDA with the administrator, the IP and the replacement (NFR-12)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enter(db, setup, "COR128");

      const result = await correct(db, setup, stayId, { plate: "COR123" });

      if (!result.ok) throw new Error(result.reason);
      const events = await db.auditEvent.findMany({ where: { action: "STAY_CORRECTED", ip: IP } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        userId: setup.administratorId,
        entity: "estadia",
        entityId: result.stayId,
        ip: IP,
        occurredAt: CORRECTED_AT,
        detail: null,
      });
    });
  });
});

describe("correctStay rejects, and writes nothing", () => {
  it("a plate without the format of the corrected type (FR-08, RI-01)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enter(db, setup, "COR128");

      const asMotorcycle = await correct(db, setup, stayId, {
        plate: "COR123",
        vehicleType: "MOTORCYCLE",
      });
      const tooLong = await correct(db, setup, stayId, { plate: "COR1234" });

      expect(asMotorcycle).toEqual({ ok: false, reason: "invalidPlate" });
      expect(tooLong).toEqual({ ok: false, reason: "invalidPlate" });
      const stay = await db.stay.findUniqueOrThrow({ where: { id: stayId } });
      expect(stay.status).toBe("ACTIVE");
      expect(await correctionEvents(db)).toBe(0);
    });
  });

  it("a stay that does not exist", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);

      expect(await correct(db, setup, 2_147_483_647, { plate: "COR123" })).toEqual({
        ok: false,
        reason: "notFound",
      });
      expect(await correctionEvents(db)).toBe(0);
    });
  });

  it("a stay that already left, or that was already voided or corrected (RI-04)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const closedId = await enter(db, setup, "COR128");
      await db.stay.update({
        where: { id: closedId },
        data: { status: "CLOSED", exitTime: CORRECTED_AT, exitById: setup.operatorId },
      });
      const correctedId = await enter(db, setup, "COR127");
      const first = await correct(db, setup, correctedId, { plate: "COR126" });
      if (!first.ok) throw new Error(first.reason);

      const closed = await correct(db, setup, closedId, { plate: "COR123" });
      const again = await correct(db, setup, correctedId, { plate: "COR125" });
      // The same correction twice, as when two administrators send it at once.
      const twice = await correct(db, setup, correctedId, { plate: "COR126" });

      expect(closed).toEqual({ ok: false, reason: "notActive" });
      expect(again).toEqual({ ok: false, reason: "notActive" });
      expect(twice).toEqual({ ok: false, reason: "notActive" });
      expect(await db.stay.count({ where: { replacesId: correctedId } })).toBe(1);
      expect(await db.stay.count({ where: { replacesId: closedId } })).toBe(0);
      expect(await correctionEvents(db)).toBe(1);
    });
  });

  it("a correction that changes nothing, once the plate is normalized", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enter(db, setup, "COR123", "CAR", "Kia");

      const result = await correct(db, setup, stayId, {
        plate: "cor-123",
        color: " Azul ",
        brand: "Kia",
      });

      expect(result).toEqual({ ok: false, reason: "noChanges" });
      const stay = await db.stay.findUniqueOrThrow({ where: { id: stayId } });
      expect(stay.status).toBe("ACTIVE");
      expect(await correctionEvents(db)).toBe(0);
    });
  });

  it("a corrected plate that another stay has active (RI-02)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      await enter(db, setup, "COR123");
      const stayId = await enter(db, setup, "COR128");

      const result = await correct(db, setup, stayId, { plate: "COR123" });

      expect(result).toEqual({ ok: false, reason: "plateActive" });
      const stay = await db.stay.findUniqueOrThrow({ where: { id: stayId } });
      expect(stay.status).toBe("ACTIVE");
      expect(await db.stay.count({ where: { plate: "COR123", status: "ACTIVE" } })).toBe(1);
      expect(await correctionEvents(db)).toBe(0);
    });
  });
});

// BR-20: setUp gives bicycles no rate, as in production until the administrator
// sets it.
async function enterBicycle(db: Prisma.TransactionClient, setup: SetUp): Promise<number> {
  const rate = await setRate(db, {
    vehicleType: "BICYCLE",
    valuePerMinute: 10,
    createdById: setup.administratorId,
    now: RATES_FROM,
  });
  if (!rate.ok) throw new Error("setup failed");
  return enter(db, setup, "", "BICYCLE", "GW");
}

describe("correctStay of a bicycle (BR-20)", () => {
  it("corrects its color or brand and keeps its code, even if a plate is sent", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enterBicycle(db, setup);
      const stay = await db.stay.findUniqueOrThrow({ where: { id: stayId } });

      const result = await correct(db, setup, stayId, {
        plate: "COR123",
        vehicleType: "BICYCLE",
        color: "Roja",
        brand: null,
      });

      if (!result.ok) throw new Error(result.reason);
      const replacement = await db.stay.findUniqueOrThrow({ where: { id: result.stayId } });
      expect(replacement).toMatchObject({
        plate: stay.plate,
        vehicleType: "BICYCLE",
        color: "Roja",
        brand: null,
        status: "ACTIVE",
        entryTime: ENTRY,
        rateId: stay.rateId,
        replacesId: stayId,
      });
    });
  });

  it("rejects a change between a bicycle and a car or a motorcycle, and writes nothing", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const bicycleId = await enterBicycle(db, setup);
      const carId = await enter(db, setup, "COR128");

      const toCar = await correct(db, setup, bicycleId, { plate: "COR123", vehicleType: "CAR" });
      const toMotorcycle = await correct(db, setup, bicycleId, {
        plate: "COR12A",
        vehicleType: "MOTORCYCLE",
      });
      const toBicycle = await correct(db, setup, carId, { vehicleType: "BICYCLE" });

      for (const result of [toCar, toMotorcycle, toBicycle]) {
        expect(result).toEqual({ ok: false, reason: "typeChange" });
      }
      for (const id of [bicycleId, carId]) {
        const stay = await db.stay.findUniqueOrThrow({ where: { id } });
        expect(stay.status).toBe("ACTIVE");
      }
      expect(await correctionEvents(db)).toBe(0);
    });
  });

  it("rejects a correction of a bicycle that changes nothing", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enterBicycle(db, setup);

      const result = await correct(db, setup, stayId, {
        vehicleType: "BICYCLE",
        color: " Azul ",
        brand: "GW",
      });

      expect(result).toEqual({ ok: false, reason: "noChanges" });
      expect(await correctionEvents(db)).toBe(0);
    });
  });
});

describe("correctStay with another vehicle type (BR-11, BR-19)", () => {
  it("takes the rate of the new type in force at the original entry, not the current one", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enter(db, setup, "COR12A", "MOTORCYCLE");
      const carAtEntry = await db.rate.findFirstOrThrow({
        where: { vehicleType: "CAR", validTo: null },
      });
      // The car rate changes after the entry and before the correction.
      const changed = await setRate(db, {
        vehicleType: "CAR",
        valuePerMinute: 200,
        createdById: setup.administratorId,
        now: new Date("2026-11-09T14:00:00.000Z"),
      });
      if (!changed.ok) throw new Error("setup failed");

      const result = await correct(db, setup, stayId, { plate: "COR123", vehicleType: "CAR" });

      if (!result.ok) throw new Error(result.reason);
      const replacement = await db.stay.findUniqueOrThrow({ where: { id: result.stayId } });
      expect(replacement).toMatchObject({ vehicleType: "CAR", rateId: carAtEntry.id });
      expect(replacement.rateId).not.toBe(changed.rateId);
    });
  });

  it("rejects it when the new type had no rate at the original entry, and writes nothing", async () => {
    await asApp(async (db) => {
      // The motorcycle rate starts after the car entered.
      const setup = await setUp(db, { motorcycleRateFrom: new Date("2026-11-09T14:00:00.000Z") });
      const stayId = await enter(db, setup, "COR123");

      const result = await correct(db, setup, stayId, {
        plate: "COR12A",
        vehicleType: "MOTORCYCLE",
      });

      expect(result).toEqual({ ok: false, reason: "noRate" });
      const stay = await db.stay.findUniqueOrThrow({ where: { id: stayId } });
      expect(stay.status).toBe("ACTIVE");
      expect(await correctionEvents(db)).toBe(0);
    });
  });

  // Passes from the start, on purpose: the correction never counted spaces. The
  // vehicle is already inside, and BR-19 does not affect the vehicles inside.
  it("corrects it even when the new type has no spaces left", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const changedBy = { userId: setup.administratorId, ip: IP };
      const full = await setCapacity(db, {
        vehicleType: "CAR",
        spaces: 1,
        now: RATES_FROM,
        changedBy,
      });
      if (!full.ok) throw new Error("setup failed");
      await enter(db, setup, "COR123");
      const stayId = await enter(db, setup, "COR12A", "MOTORCYCLE");

      const result = await correct(db, setup, stayId, { plate: "COR124", vehicleType: "CAR" });

      expect(result).toMatchObject({ ok: true });
      expect(await db.stay.count({ where: { vehicleType: "CAR", status: "ACTIVE" } })).toBe(2);
      expect(await db.stay.count({ where: { vehicleType: "MOTORCYCLE", status: "ACTIVE" } })).toBe(
        0,
      );
    });
  });

  it("takes the lock of the replacement's type before reading the stay", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enter(db, setup, "COR12A", "MOTORCYCLE");
      const calls: string[] = [];
      const recorded = new Proxy(db, {
        get(object, property) {
          if (property === "stay") {
            return new Proxy(object.stay, {
              get(stay, method) {
                const value = Reflect.get(stay, method);
                if (typeof value !== "function") return value;
                return (...args: unknown[]) => {
                  calls.push(`stay.${String(method)}`);
                  return value.apply(stay, args);
                };
              },
            });
          }
          if (property === "$executeRaw") {
            return (query: TemplateStringsArray, ...values: unknown[]) => {
              calls.push(`lock ${values[1]}`);
              return object.$executeRaw(query, ...values);
            };
          }
          return Reflect.get(object, property);
        },
      });

      const result = await correct(recorded, setup, stayId, {
        plate: "COR123",
        vehicleType: "CAR",
      });

      expect(result).toMatchObject({ ok: true });
      // 1 is the key of cars (capacity.ts).
      expect(calls.slice(0, 2)).toEqual(["lock 1", "stay.findUnique"]);
    });
  });

  it("voids nothing if the stay left after it was read, as when an exit gets there first (RI-04)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enter(db, setup, "COR128");
      // The exit closes the stay right before the correction voids it.
      const exitFirst = new Proxy(db, {
        get(object, property) {
          if (property === "stay") {
            return new Proxy(object.stay, {
              get(stay, method) {
                if (method === "updateMany") {
                  return async (args: Prisma.StayUpdateManyArgs) => {
                    await object.stay.update({
                      where: { id: stayId },
                      data: {
                        status: "CLOSED",
                        exitTime: CORRECTED_AT,
                        exitById: setup.operatorId,
                      },
                    });
                    return object.stay.updateMany(args);
                  };
                }
                return Reflect.get(stay, method);
              },
            });
          }
          return Reflect.get(object, property);
        },
      });

      const result = await correct(exitFirst, setup, stayId, { plate: "COR123" });

      expect(result).toEqual({ ok: false, reason: "notActive" });
      const stay = await db.stay.findUniqueOrThrow({ where: { id: stayId } });
      expect(stay.status).toBe("CLOSED");
      expect(await db.stay.count({ where: { replacesId: stayId } })).toBe(0);
      expect(await correctionEvents(db)).toBe(0);
    });
  });
});

// A transaction on another connection holds the lock of a vehicle type until the
// test lets it go. It writes nothing, so the correction waits only for the lock.
async function holdLock(vehicleType: VehicleType) {
  let release!: () => void;
  let taken!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const lockTaken = new Promise<void>((resolve) => (taken = resolve));
  const transaction = prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
      await lockVehicleType(tx, vehicleType);
      taken();
      await held;
    },
    { timeout: 15_000 },
  );
  await Promise.race([lockTaken, transaction]);
  return { release, transaction };
}

describe("correctStay at the same time as an entry of the new type (BR-19)", () => {
  it("waits until the transaction holding the lock of the replacement's type ends", async () => {
    const holder = await holdLock("CAR");
    let corrected = false;
    const correction = asApp(async (db) => {
      const setup = await setUp(db);
      const stayId = await enter(db, setup, "COR12A", "MOTORCYCLE");
      expect(
        await correct(db, setup, stayId, { plate: "COR123", vehicleType: "CAR" }),
      ).toMatchObject({ ok: true });
      corrected = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(corrected).toBe(false);
    } finally {
      holder.release();
      await holder.transaction;
      await correction;
    }
    expect(corrected).toBe(true);
  });

  it("does not wait for the lock of the type it leaves", async () => {
    const holder = await holdLock("MOTORCYCLE");
    let corrected = false;
    try {
      await asApp(async (db) => {
        // The motorcycle entered before the lock was taken: only the correction runs now.
        const setup = await setUp(db);
        const stayId = await db.stay.create({
          data: {
            plate: "COR12A",
            vehicleType: "MOTORCYCLE",
            color: "Azul",
            entryTime: ENTRY,
            entryById: setup.operatorId,
            rateId: (
              await db.rate.findFirstOrThrow({
                where: { vehicleType: "MOTORCYCLE", validTo: null },
              })
            ).id,
            gracePeriodId: (await db.gracePeriod.findFirstOrThrow({ where: { validTo: null } })).id,
          },
        });
        const result = await correct(db, setup, stayId.id, { plate: "COR123", vehicleType: "CAR" });
        expect(result).toMatchObject({ ok: true });
        corrected = true;
      });
    } finally {
      holder.release();
      await holder.transaction;
    }
    expect(corrected).toBe(true);
  });
});

const EXIT = new Date("2026-11-09T14:02:00.000Z");

// An entry at 8:02 and, an hour later unless another exit is given, its exit,
// registered by another operator than the entry, as in a change of shift.
// Returns the stay and its receipt.
async function enterAndLeave(
  db: Prisma.TransactionClient,
  setup: SetUp,
  plate: string,
  vehicleType: VehicleType = "CAR",
  exitTime: Date = EXIT,
) {
  const stayId = await enter(db, setup, plate, vehicleType);
  const exitOperator = await db.user.create({
    data: {
      name: "Operador de salidas",
      email: "operador.salidas.correcciones@example.com",
      passwordHash: "not-a-real-hash",
      role: "OPERATOR",
    },
  });
  const exit = await registerExit(db, {
    stayId,
    userId: exitOperator.id,
    ip: IP,
    now: exitTime,
  });
  if (!exit.ok) throw new Error(`exit failed: ${exit.reason}`);
  const receipt = await db.receipt.findUniqueOrThrow({ where: { id: exit.receiptId } });
  return { stayId, exitOperatorId: exitOperator.id, receipt };
}

function correctClosed(
  db: Prisma.TransactionClient,
  setup: SetUp,
  stayId: number,
  changes: { plate?: string; vehicleType?: VehicleType; color?: string; brand?: string | null },
) {
  return correctStay(db, {
    stayId,
    seen: "CLOSED",
    plate: changes.plate ?? "COR128",
    vehicleType: changes.vehicleType ?? "CAR",
    color: changes.color ?? "Azul",
    brand: changes.brand,
    reason: "Placa mal digitada",
    userId: setup.administratorId,
    ip: IP,
    now: CORRECTED_AT,
  });
}

describe("correctStay of a closed stay (FR-21, BR-17)", () => {
  it("voids it with the reason and keeps its exit and its receipt (BR-12, data model, decision 5)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { stayId, exitOperatorId, receipt } = await enterAndLeave(db, setup, "COR128");

      const result = await correctClosed(db, setup, stayId, { plate: "COR123" });

      expect(result).toMatchObject({ ok: true });
      const voided = await db.stay.findUniqueOrThrow({
        where: { id: stayId },
        include: { receipt: true },
      });
      expect(voided).toMatchObject({
        plate: "COR128",
        status: "VOIDED",
        voidedAt: CORRECTED_AT,
        voidedById: setup.administratorId,
        voidReason: "Placa mal digitada",
        exitTime: EXIT,
        exitById: exitOperatorId,
      });
      // RI-12: the receipt is never edited.
      expect(voided.receipt).toEqual(receipt);
    });
  });

  it("creates a closed replacement with the same entry and exit and the users who registered them (RI-19, BR-16)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const cap = await setPeriodCap(db, {
        hours: 12,
        value: 11_000,
        now: RATES_FROM,
        changedBy: { userId: setup.administratorId, ip: IP },
      });
      if (!cap.ok) throw new Error("setup failed");
      const { stayId, exitOperatorId } = await enterAndLeave(db, setup, "COR128");
      const original = await db.stay.findUniqueOrThrow({ where: { id: stayId } });
      // The grace period changes after the exit and before the correction.
      const grace = await setGracePeriod(db, {
        minutes: 10,
        createdById: setup.administratorId,
        now: new Date("2026-11-09T14:30:00.000Z"),
      });
      if (!grace.ok) throw new Error("setup failed");

      const result = await correctClosed(db, setup, stayId, { plate: "cor-123", brand: " Kia " });

      if (!result.ok) throw new Error(result.reason);
      const replacement = await db.stay.findUniqueOrThrow({ where: { id: result.stayId } });
      expect(replacement).toMatchObject({
        plate: "COR123",
        vehicleType: "CAR",
        color: "Azul",
        brand: "Kia",
        status: "CLOSED",
        entryTime: ENTRY,
        entryById: setup.operatorId,
        exitTime: EXIT,
        exitById: exitOperatorId,
        rateId: original.rateId,
        gracePeriodId: original.gracePeriodId,
        periodCapId: cap.periodCapId,
        replacesId: stayId,
        voidedAt: null,
      });
    });
  });

  it("issues a new receipt with the next number for the same minutes (RI-11, RI-12)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { stayId, receipt } = await enterAndLeave(db, setup, "COR128");

      const result = await correctClosed(db, setup, stayId, { plate: "COR123" });

      if (!result.ok) throw new Error(result.reason);
      const created = await db.receipt.findUniqueOrThrow({ where: { stayId: result.stayId } });
      expect(created.number).toBeGreaterThan(receipt.number);
      // 60 minutes at $230, without a cap.
      expect(created).toMatchObject({
        fullMinutes: 60,
        subtotal: 13_800,
        capDiscount: 0,
        roundingAdjustment: 0,
        total: 13_800,
      });
    });
  });

  it("issues a new receipt with the same total when only the color changes", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { stayId, receipt } = await enterAndLeave(db, setup, "COR12A", "MOTORCYCLE");

      const result = await correctClosed(db, setup, stayId, {
        plate: "COR12A",
        vehicleType: "MOTORCYCLE",
        color: "Rojo",
      });

      if (!result.ok) throw new Error(result.reason);
      const created = await db.receipt.findUniqueOrThrow({ where: { stayId: result.stayId } });
      expect(created.number).not.toBe(receipt.number);
      // 60 minutes at $161 = $9.660, rounded down to $9.650 (BR-07).
      expect(created).toMatchObject({ fullMinutes: 60, roundingAdjustment: 10, total: 9_650 });
      expect(created.total).toBe(receipt.total);
    });
  });

  it("keeps the grace period of the voided stay: within it, the new receipt is $0 (BR-08)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      // 3 minutes and 59 seconds, within the 5 minutes of grace.
      const exitTime = new Date("2026-11-09T13:05:59.000Z");
      const { stayId, receipt } = await enterAndLeave(db, setup, "COR128", "CAR", exitTime);

      const result = await correctClosed(db, setup, stayId, { plate: "COR123" });

      if (!result.ok) throw new Error(result.reason);
      const created = await db.receipt.findUniqueOrThrow({ where: { stayId: result.stayId } });
      expect(receipt.total).toBe(0);
      expect(created).toMatchObject({ fullMinutes: 3, subtotal: 0, total: 0 });
    });
  });

  it("records one ESTADIA_CORREGIDA and no other exit (NFR-12)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { stayId } = await enterAndLeave(db, setup, "COR128");

      const result = await correctClosed(db, setup, stayId, { plate: "COR123" });

      if (!result.ok) throw new Error(result.reason);
      const events = await db.auditEvent.findMany({ where: { action: "STAY_CORRECTED", ip: IP } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        userId: setup.administratorId,
        entity: "estadia",
        entityId: result.stayId,
        occurredAt: CORRECTED_AT,
        detail: null,
      });
      // Only the exit of the voided stay: the correction is not a new exit.
      expect(await db.auditEvent.count({ where: { action: "EXIT_REGISTERED", ip: IP } })).toBe(1);
    });
  });
});

describe("correctStay of a closed stay with another vehicle type (BR-11)", () => {
  it("recalculates the charge with the rate of the new type in force at the entry and the cap (example 36)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const cap = await setPeriodCap(db, {
        hours: 12,
        value: 11_000,
        now: RATES_FROM,
        changedBy: { userId: setup.administratorId, ip: IP },
      });
      if (!cap.ok) throw new Error("setup failed");
      const { stayId, receipt } = await enterAndLeave(db, setup, "COR12A", "MOTORCYCLE");
      const carAtEntry = await db.rate.findFirstOrThrow({
        where: { vehicleType: "CAR", validTo: null },
      });
      // The car rate changes after the exit and before the correction.
      const changed = await setRate(db, {
        vehicleType: "CAR",
        valuePerMinute: 200,
        createdById: setup.administratorId,
        now: new Date("2026-11-09T14:30:00.000Z"),
      });
      if (!changed.ok) throw new Error("setup failed");

      const result = await correctClosed(db, setup, stayId, {
        plate: "COR123",
        vehicleType: "CAR",
      });

      if (!result.ok) throw new Error(result.reason);
      expect(receipt.total).toBe(9_650);
      const replacement = await db.stay.findUniqueOrThrow({
        where: { id: result.stayId },
        include: { receipt: true },
      });
      expect(replacement.rateId).toBe(carAtEntry.id);
      // 60 minutes at $230 = $13.800, and the cap of $11.000 for the first 12 hours.
      expect(replacement.receipt).toMatchObject({
        fullMinutes: 60,
        subtotal: 13_800,
        capDiscount: 2_800,
        roundingAdjustment: 0,
        total: 11_000,
      });
    });
  });

  // Passes from the start, on purpose: the closed correction looks up the rate
  // like the active one.
  it("rejects it when the new type had no rate at the entry, and writes nothing", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db, { motorcycleRateFrom: new Date("2026-11-09T14:30:00.000Z") });
      const { stayId } = await enterAndLeave(db, setup, "COR123");

      const result = await correctClosed(db, setup, stayId, {
        plate: "COR12A",
        vehicleType: "MOTORCYCLE",
      });

      expect(result).toEqual({ ok: false, reason: "noRate" });
      const stay = await db.stay.findUniqueOrThrow({ where: { id: stayId } });
      expect(stay.status).toBe("CLOSED");
      expect(await db.stay.count({ where: { replacesId: stayId } })).toBe(0);
      expect(await correctionEvents(db)).toBe(0);
    });
  });
});

describe("correctStay of a stay that is not as the administrator saw it (RI-04)", () => {
  it("rejects a closed correction of a stay that is voided, corrected or active, and writes nothing", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { stayId: correctedId } = await enterAndLeave(db, setup, "COR127");
      const first = await correctClosed(db, setup, correctedId, { plate: "COR126" });
      if (!first.ok) throw new Error(first.reason);
      const activeId = await enter(db, setup, "COR128");

      const again = await correctClosed(db, setup, correctedId, { plate: "COR125" });
      const replacementAgain = await correctClosed(db, setup, first.stayId, { plate: "COR126" });
      const active = await correctClosed(db, setup, activeId, { plate: "COR123" });

      expect(again).toEqual({ ok: false, reason: "changed" });
      // The replacement is closed: correcting it again is a new correction, not this one.
      expect(replacementAgain).toEqual({ ok: false, reason: "noChanges" });
      expect(active).toEqual({ ok: false, reason: "changed" });
      expect(await db.stay.count({ where: { replacesId: correctedId } })).toBe(1);
      expect((await db.stay.findUniqueOrThrow({ where: { id: activeId } })).status).toBe("ACTIVE");
      expect(await correctionEvents(db)).toBe(1);
    });
  });

  it("voids nothing if the stay was voided after it was read (FR-15)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { stayId } = await enterAndLeave(db, setup, "COR128");
      // Another administrator voids the stay right before the correction does.
      const voidFirst = new Proxy(db, {
        get(object, property) {
          if (property === "stay") {
            return new Proxy(object.stay, {
              get(stay, method) {
                if (method === "updateMany") {
                  return async (args: Prisma.StayUpdateManyArgs) => {
                    await voidStay(object, {
                      stayId,
                      seen: "CLOSED",
                      reason: "Anulada por otro administrador",
                      userId: setup.administratorId,
                      ip: IP,
                      now: CORRECTED_AT,
                    });
                    return object.stay.updateMany(args);
                  };
                }
                return Reflect.get(stay, method);
              },
            });
          }
          return Reflect.get(object, property);
        },
      });

      const result = await correctClosed(voidFirst, setup, stayId, { plate: "COR123" });

      expect(result).toEqual({ ok: false, reason: "changed" });
      const stay = await db.stay.findUniqueOrThrow({ where: { id: stayId } });
      expect(stay.voidReason).toBe("Anulada por otro administrador");
      expect(await db.stay.count({ where: { replacesId: stayId } })).toBe(0);
      expect(await db.receipt.count({ where: { stay: { plate: "COR123" } } })).toBe(0);
      expect(await correctionEvents(db)).toBe(0);
    });
  });
});

// A closed stay saved for real, so another connection sees it, from 2029 so it
// does not fall in any period other tests count. The test deletes it at the end,
// with its replacement if a correction made one.
async function savedClosedStay() {
  const suffix = randomUUID();
  const operator = await prisma.user.create({
    data: {
      name: "Operador de la carrera",
      email: `carrera-operador-${suffix}@prueba.local`,
      passwordHash: "not-a-real-hash",
      role: "OPERATOR",
    },
  });
  const administrator = await prisma.user.create({
    data: {
      name: "Administrador de la carrera",
      email: `carrera-admin-${suffix}@prueba.local`,
      passwordHash: "not-a-real-hash",
      role: "ADMINISTRATOR",
    },
  });
  const legalCap = await prisma.legalCap.findFirstOrThrow({ where: { vehicleType: "CAR" } });
  // Closed versions, so they never are the current ones.
  const rate = await prisma.rate.create({
    data: {
      vehicleType: "CAR",
      valuePerMinute: 230,
      legalCapId: legalCap.id,
      validFrom: new Date("2029-01-01T00:00:00.000Z"),
      validTo: new Date("2029-01-02T00:00:00.000Z"),
      createdById: administrator.id,
    },
  });
  const grace = await prisma.gracePeriod.create({
    data: {
      minutes: 5,
      validFrom: new Date("2029-01-01T00:00:00.000Z"),
      validTo: new Date("2029-01-02T00:00:00.000Z"),
      createdById: administrator.id,
    },
  });
  const stay = await prisma.stay.create({
    data: {
      plate: "CRZ901",
      vehicleType: "CAR",
      color: "Azul",
      status: "CLOSED",
      entryTime: new Date("2029-01-01T13:02:00.000Z"),
      entryById: operator.id,
      exitTime: new Date("2029-01-01T14:02:00.000Z"),
      exitById: operator.id,
      rateId: rate.id,
      gracePeriodId: grace.id,
    },
  });
  await prisma.receipt.create({
    data: {
      stayId: stay.id,
      fullMinutes: 60,
      subtotal: 13_800,
      roundingAdjustment: 0,
      total: 13_800,
    },
  });
  const users = [operator.id, administrator.id];
  return {
    stayId: stay.id,
    administratorId: administrator.id,
    // As the owner, not as parkapp_app, which cannot delete (RI-13). By id: the
    // stay and its replacement, if a correction made one.
    async remove() {
      const stays = { OR: [{ id: stay.id }, { replacesId: stay.id }] };
      await prisma.auditEvent.deleteMany({ where: { userId: { in: users } } });
      await prisma.receipt.deleteMany({ where: { stay: stays } });
      await prisma.stay.deleteMany({ where: { replacesId: stay.id } });
      await prisma.stay.delete({ where: { id: stay.id } });
      await prisma.gracePeriod.delete({ where: { id: grace.id } });
      await prisma.rate.delete({ where: { id: rate.id } });
      await prisma.user.deleteMany({ where: { id: { in: users } } });
    },
  };
}

describe("correctStay of a closed stay at the same time as a void (FR-15, RI-04)", () => {
  it("waits for the stay the void holds and then writes nothing: only one of the two is made", async () => {
    const saved = await savedClosedStay();
    try {
      // The void runs on another connection and holds the stay until it commits.
      let release!: () => void;
      let voided!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const voidDone = new Promise<void>((resolve) => (voided = resolve));
      const voiding = prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
          const result = await voidStay(tx, {
            stayId: saved.stayId,
            seen: "CLOSED",
            reason: "Anulada por otro administrador",
            userId: saved.administratorId,
            ip: IP,
            now: CORRECTED_AT,
          });
          voided();
          await held;
          return result;
        },
        { timeout: 15_000 },
      );
      await Promise.race([voidDone, voiding]);

      let finished = false;
      const correcting = prisma
        .$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
            return correctStay(tx, {
              stayId: saved.stayId,
              seen: "CLOSED",
              plate: "CRZ902",
              vehicleType: "CAR",
              color: "Azul",
              reason: "Placa mal digitada",
              userId: saved.administratorId,
              ip: IP,
              now: CORRECTED_AT,
            });
          },
          { timeout: 15_000 },
        )
        .finally(() => (finished = true));
      try {
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(finished).toBe(false);
      } finally {
        // Both end before the stay is deleted, even if the test failed.
        release();
        await Promise.allSettled([voiding, correcting]);
      }

      expect(await voiding).toEqual({ ok: true });
      expect(await correcting).toEqual({ ok: false, reason: "changed" });
      const stay = await prisma.stay.findUniqueOrThrow({ where: { id: saved.stayId } });
      expect(stay.voidReason).toBe("Anulada por otro administrador");
      expect(await prisma.stay.count({ where: { replacesId: saved.stayId } })).toBe(0);
      expect(
        await prisma.auditEvent.count({
          where: { action: "STAY_CORRECTED", userId: saved.administratorId },
        }),
      ).toBe(0);
    } finally {
      await saved.remove();
    }
  });
});

describe("correctStay of a closed stay, which takes no space and is not active (BR-19, RI-02)", () => {
  it("does not wait for the lock of the replacement's type", async () => {
    const holder = await holdLock("CAR");
    let corrected = false;
    const correction = asApp(async (db) => {
      const setup = await setUp(db);
      const left = await enterAndLeave(db, setup, "COR12A", "MOTORCYCLE");
      expect(
        await correctClosed(db, setup, left.stayId, { plate: "COR123", vehicleType: "CAR" }),
      ).toMatchObject({ ok: true });
      corrected = true;
    });
    try {
      // Long enough for the whole test, which only waits if it asks for the lock.
      await Promise.race([correction, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      expect(corrected).toBe(true);
    } finally {
      holder.release();
      await holder.transaction;
      await correction;
    }
  });

  it("corrects it even when the corrected plate is inside again", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { stayId } = await enterAndLeave(db, setup, "COR128");
      // The vehicle with the right plate came back after its exit and is inside.
      const inside = await registerEntry(db, {
        plate: "COR123",
        vehicleType: "CAR",
        color: "Azul",
        userId: setup.operatorId,
        ip: IP,
        now: new Date("2026-11-09T14:30:00.000Z"),
      });
      if (!inside.ok) throw new Error(`entry failed: ${inside.reason}`);

      const result = await correctClosed(db, setup, stayId, { plate: "COR123" });

      if (!result.ok) throw new Error(result.reason);
      const replacement = await db.stay.findUniqueOrThrow({ where: { id: result.stayId } });
      expect(replacement).toMatchObject({ plate: "COR123", status: "CLOSED" });
      expect((await db.stay.findUniqueOrThrow({ where: { id: inside.stayId } })).status).toBe(
        "ACTIVE",
      );
    });
  });
});
