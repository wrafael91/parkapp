import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { config } from "../../config.js";
import { createPrismaClient } from "../../db.js";
import type { Prisma, VehicleType } from "../../generated/prisma/client.js";
import { lockVehicleType } from "../capacity/capacity.js";
import { setPeriodCap } from "../rates/period-cap.js";
import { setGracePeriod, setRate } from "../rates/rate-settings.js";
import { closeCurrentVersions } from "../../versions.test-helper.js";
import { registerEntry } from "./entry.service.js";
import { correctExit } from "./exit-correction.service.js";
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
// In Bogotá: the car enters at 8:02, the motorcycle at 8:30, and at 9:02 the
// motorcycle leaves but its exit is registered to the car.
const CAR_ENTRY = new Date("2026-11-09T13:02:00.000Z");
const MOTORCYCLE_ENTRY = new Date("2026-11-09T13:30:00.000Z");
const EXIT = new Date("2026-11-09T14:02:00.000Z");
const CORRECTED_AT = new Date("2026-11-09T15:00:00.000Z");
const IP = "203.0.113.48";

interface SetUp {
  operatorId: number;
  exitOperatorId: number;
  administratorId: number;
}

// An operator who registers the entries, another one who registers the exits, as
// in a change of shift, an administrator who corrects them, and the production
// rates and grace period ($230, $161 and 5 minutes). The SAL plates are only for
// these tests.
async function setUp(db: Prisma.TransactionClient, options: { cap?: number } = {}): Promise<SetUp> {
  const [operator, exitOperator, administrator] = await Promise.all(
    [
      ["Operador de ingresos", "operador.ingresos.salidas@example.com", "OPERATOR"],
      ["Operador de salidas", "operador.salidas.salidas@example.com", "OPERATOR"],
      ["Administrador de salidas", "admin.salidas@example.com", "ADMINISTRATOR"],
    ].map(([name, email, role]) =>
      db.user.create({
        data: {
          name,
          email,
          passwordHash: "not-a-real-hash",
          role: role as "OPERATOR" | "ADMINISTRATOR",
        },
      }),
    ),
  );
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
    now: RATES_FROM,
  });
  const grace = await setGracePeriod(db, {
    minutes: 5,
    createdById: administrator.id,
    now: RATES_FROM,
  });
  if (!car.ok || !motorcycle.ok || !grace.ok) throw new Error("setup failed");
  if (options.cap !== undefined) {
    const cap = await setPeriodCap(db, {
      hours: 12,
      value: options.cap,
      now: RATES_FROM,
      changedBy: { userId: administrator.id, ip: IP },
    });
    if (!cap.ok) throw new Error("setup failed");
  }
  return {
    operatorId: operator.id,
    exitOperatorId: exitOperator.id,
    administratorId: administrator.id,
  };
}

async function enter(
  db: Prisma.TransactionClient,
  setup: SetUp,
  plate: string,
  vehicleType: VehicleType,
  now: Date,
): Promise<number> {
  const result = await registerEntry(db, {
    plate,
    vehicleType,
    color: "Azul",
    brand: "Kia",
    userId: setup.operatorId,
    ip: IP,
    now,
  });
  if (!result.ok) throw new Error(`entry failed: ${result.reason}`);
  return result.stayId;
}

// The car SAL123 and the motorcycle SAL12A enter; the motorcycle leaves, but its
// exit is registered to the car: 60 minutes at $230, $13.800 without a cap.
// Anything given runs between the two entries.
async function wrongExit(
  db: Prisma.TransactionClient,
  setup: SetUp,
  betweenEntries?: () => Promise<void>,
) {
  const car = await enter(db, setup, "SAL123", "CAR", CAR_ENTRY);
  await betweenEntries?.();
  const motorcycle = await enter(db, setup, "SAL12A", "MOTORCYCLE", MOTORCYCLE_ENTRY);
  const exit = await registerExit(db, {
    stayId: car,
    userId: setup.exitOperatorId,
    ip: IP,
    now: EXIT,
  });
  if (!exit.ok) throw new Error(`exit failed: ${exit.reason}`);
  const receipt = await db.receipt.findUniqueOrThrow({ where: { id: exit.receiptId } });
  return { car, motorcycle, receipt };
}

function correct(db: Prisma.TransactionClient, setup: SetUp, stayId: number, exitStayId: number) {
  return correctExit(db, {
    stayId,
    exitStayId,
    reason: "La salida era de la moto",
    userId: setup.administratorId,
    ip: IP,
    now: CORRECTED_AT,
  });
}

async function correctionEvents(db: Prisma.TransactionClient): Promise<number> {
  return db.auditEvent.count({ where: { action: "STAY_CORRECTED", ip: IP } });
}

describe("correctExit (FR-22, BR-17)", () => {
  it("voids the stay closed by mistake with the reason, and keeps its exit and its receipt", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { car, motorcycle, receipt } = await wrongExit(db, setup);

      const result = await correct(db, setup, car, motorcycle);

      expect(result).toMatchObject({ ok: true });
      const voided = await db.stay.findUniqueOrThrow({
        where: { id: car },
        include: { receipt: true },
      });
      expect(voided).toMatchObject({
        status: "VOIDED",
        voidedAt: CORRECTED_AT,
        voidedById: setup.administratorId,
        voidReason: "La salida era de la moto",
        exitTime: EXIT,
        exitById: setup.exitOperatorId,
      });
      // RI-12: the receipt is never edited.
      expect(voided.receipt).toEqual(receipt);
    });
  });

  it("replaces it with an active stay with the same data and entry (RI-19)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db, { cap: 11_000 });
      // The grace period changes between the two entries, so each stay has its own.
      const { car, motorcycle } = await wrongExit(db, setup, async () => {
        const grace = await setGracePeriod(db, {
          minutes: 10,
          createdById: setup.administratorId,
          now: new Date("2026-11-09T13:15:00.000Z"),
        });
        if (!grace.ok) throw new Error("setup failed");
      });
      const original = await db.stay.findUniqueOrThrow({ where: { id: car } });
      const left = await db.stay.findUniqueOrThrow({ where: { id: motorcycle } });
      expect(left.gracePeriodId).not.toBe(original.gracePeriodId);

      const result = await correct(db, setup, car, motorcycle);

      if (!result.ok) throw new Error(result.reason);
      const replacement = await db.stay.findUniqueOrThrow({ where: { id: result.stayId } });
      expect(replacement).toMatchObject({
        plate: "SAL123",
        vehicleType: "CAR",
        color: "Azul",
        brand: "Kia",
        status: "ACTIVE",
        entryTime: CAR_ENTRY,
        entryById: setup.operatorId,
        exitTime: null,
        exitById: null,
        rateId: original.rateId,
        gracePeriodId: original.gracePeriodId,
        periodCapId: original.periodCapId,
        replacesId: car,
      });
      expect(original.periodCapId).not.toBeNull();
    });
  });

  it("closes the stay of the vehicle that left with that exit and the user who registered it", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { car, motorcycle } = await wrongExit(db, setup);

      const result = await correct(db, setup, car, motorcycle);

      expect(result).toMatchObject({ ok: true });
      const left = await db.stay.findUniqueOrThrow({ where: { id: motorcycle } });
      expect(left).toMatchObject({
        plate: "SAL12A",
        vehicleType: "MOTORCYCLE",
        status: "CLOSED",
        entryTime: MOTORCYCLE_ENTRY,
        exitTime: EXIT,
        exitById: setup.exitOperatorId,
        replacesId: null,
        voidedAt: null,
      });
      // Not replaced: it is the same stay, now closed.
      expect(await db.stay.count({ where: { replacesId: motorcycle } })).toBe(0);
    });
  });

  it("issues it a new receipt with the next number, charged with its own rate up to that exit (BR-11)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { car, motorcycle, receipt } = await wrongExit(db, setup);

      const result = await correct(db, setup, car, motorcycle);

      if (!result.ok) throw new Error(result.reason);
      const created = await db.receipt.findUniqueOrThrow({ where: { stayId: motorcycle } });
      expect(created.id).toBe(result.receiptId);
      expect(created.number).toBeGreaterThan(receipt.number);
      // 32 minutes at $161 = $5.152, rounded down to $5.150 (BR-07).
      expect(created).toMatchObject({
        fullMinutes: 32,
        subtotal: 5_152,
        capDiscount: 0,
        roundingAdjustment: 2,
        total: 5_150,
      });
    });
  });

  it("charges it with its own cap and keeps its grace period (BR-08, BR-18)", async () => {
    await asApp(async (db) => {
      // A cap of $4.000 for 12 hours, lower than the 32 minutes of the motorcycle.
      const setup = await setUp(db, { cap: 4_000 });
      const { car, motorcycle } = await wrongExit(db, setup);
      // A motorcycle that entered 3 minutes before the exit, within the grace.
      const late = await enter(
        db,
        setup,
        "SAL13A",
        "MOTORCYCLE",
        new Date("2026-11-09T13:59:00.000Z"),
      );

      const capped = await correct(db, setup, car, motorcycle);
      if (!capped.ok) throw new Error(capped.reason);
      const otherCar = await enter(db, setup, "SAL124", "CAR", CAR_ENTRY);
      const exit = await registerExit(db, {
        stayId: otherCar,
        userId: setup.exitOperatorId,
        ip: IP,
        now: EXIT,
      });
      if (!exit.ok) throw new Error("setup failed");
      const graced = await correct(db, setup, otherCar, late);
      if (!graced.ok) throw new Error(graced.reason);

      expect(await db.receipt.findUniqueOrThrow({ where: { stayId: motorcycle } })).toMatchObject({
        subtotal: 5_152,
        capDiscount: 1_152,
        total: 4_000,
      });
      expect(await db.receipt.findUniqueOrThrow({ where: { stayId: late } })).toMatchObject({
        fullMinutes: 3,
        total: 0,
      });
    });
  });

  it("records one ESTADIA_CORREGIDA with the stay that was closed, and no other exit (NFR-12)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { car, motorcycle } = await wrongExit(db, setup);

      const result = await correct(db, setup, car, motorcycle);

      if (!result.ok) throw new Error(result.reason);
      const events = await db.auditEvent.findMany({ where: { action: "STAY_CORRECTED", ip: IP } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        userId: setup.administratorId,
        entity: "estadia",
        entityId: result.stayId,
        detail: { estadia_cerrada: motorcycle },
        occurredAt: CORRECTED_AT,
      });
      // Only the exit registered by mistake: the correction is not a new exit.
      expect(await db.auditEvent.count({ where: { action: "EXIT_REGISTERED", ip: IP } })).toBe(1);
    });
  });
});

describe("correctExit that cannot be made, which writes nothing", () => {
  async function unchanged(db: Prisma.TransactionClient, ids: number[]) {
    expect(await db.stay.count({ where: { replacesId: { in: ids } } })).toBe(0);
    expect(await correctionEvents(db)).toBe(0);
  }

  it("rejects a stay that does not exist, on either side", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { car, motorcycle } = await wrongExit(db, setup);

      expect(await correct(db, setup, 2_000_000_000, motorcycle)).toEqual({
        ok: false,
        reason: "notFound",
      });
      expect(await correct(db, setup, car, 2_000_000_000)).toEqual({
        ok: false,
        reason: "notFound",
      });
      expect((await db.stay.findUniqueOrThrow({ where: { id: car } })).status).toBe("CLOSED");
      await unchanged(db, [car, motorcycle]);
    });
  });

  it("rejects a stay closed by mistake that is not closed, or a stay that left that is not active (RI-04)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { car, motorcycle } = await wrongExit(db, setup);
      const inside = await enter(db, setup, "SAL124", "CAR", CAR_ENTRY);
      const leftToo = await enter(db, setup, "SAL13A", "MOTORCYCLE", MOTORCYCLE_ENTRY);
      const exit = await registerExit(db, {
        stayId: leftToo,
        userId: setup.exitOperatorId,
        ip: IP,
        now: EXIT,
      });
      if (!exit.ok) throw new Error("setup failed");

      // An active stay as the one closed by mistake, and a closed one as the one that left.
      expect(await correct(db, setup, inside, motorcycle)).toEqual({
        ok: false,
        reason: "changed",
      });
      expect(await correct(db, setup, car, leftToo)).toEqual({ ok: false, reason: "changed" });
      // A voided stay on either side.
      await voidStay(db, {
        stayId: leftToo,
        seen: "CLOSED",
        reason: "Prueba",
        userId: setup.administratorId,
        ip: IP,
        now: CORRECTED_AT,
      });
      expect(await correct(db, setup, leftToo, motorcycle)).toEqual({
        ok: false,
        reason: "changed",
      });
      await voidStay(db, {
        stayId: inside,
        seen: "ACTIVE",
        reason: "Prueba",
        userId: setup.administratorId,
        ip: IP,
        now: CORRECTED_AT,
      });
      expect(await correct(db, setup, car, inside)).toEqual({ ok: false, reason: "changed" });
      expect((await db.stay.findUniqueOrThrow({ where: { id: car } })).status).toBe("CLOSED");
      expect((await db.stay.findUniqueOrThrow({ where: { id: motorcycle } })).status).toBe(
        "ACTIVE",
      );
      await unchanged(db, [car, motorcycle, inside, leftToo]);
    });
  });

  it("rejects a vehicle that entered after that exit (RI-05)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { car } = await wrongExit(db, setup);
      const later = await enter(
        db,
        setup,
        "SAL13A",
        "MOTORCYCLE",
        new Date("2026-11-09T14:10:00.000Z"),
      );

      expect(await correct(db, setup, car, later)).toEqual({ ok: false, reason: "laterEntry" });
      expect((await db.stay.findUniqueOrThrow({ where: { id: later } })).status).toBe("ACTIVE");
      await unchanged(db, [car, later]);
    });
  });

  it("rejects it when the plate of the vehicle inside was registered again (RI-02)", async () => {
    await asApp(async (db) => {
      const setup = await setUp(db);
      const { car, motorcycle } = await wrongExit(db, setup);
      // The operator found the car inside and registered it again.
      const again = await enter(db, setup, "SAL123", "CAR", new Date("2026-11-09T14:20:00.000Z"));

      expect(await correct(db, setup, car, motorcycle)).toEqual({
        ok: false,
        reason: "plateActive",
      });
      expect((await db.stay.findUniqueOrThrow({ where: { id: again } })).status).toBe("ACTIVE");
      await unchanged(db, [car, motorcycle]);
    });
  });
});

// The same wrong exit, with the stays and the receipt saved directly.
async function wrongExitWithoutLocks(db: Prisma.TransactionClient, setup: SetUp) {
  const grace = await db.gracePeriod.findFirstOrThrow({ where: { validTo: null } });
  const rate = async (vehicleType: VehicleType) =>
    (await db.rate.findFirstOrThrow({ where: { vehicleType, validTo: null } })).id;
  const common = {
    color: "Azul",
    entryById: setup.operatorId,
    gracePeriodId: grace.id,
  };
  const car = await db.stay.create({
    data: {
      ...common,
      plate: "SAL123",
      vehicleType: "CAR",
      entryTime: CAR_ENTRY,
      rateId: await rate("CAR"),
      status: "CLOSED",
      exitTime: EXIT,
      exitById: setup.exitOperatorId,
    },
  });
  await db.receipt.create({
    data: {
      stayId: car.id,
      fullMinutes: 60,
      subtotal: 13_800,
      roundingAdjustment: 0,
      total: 13_800,
    },
  });
  const motorcycle = await db.stay.create({
    data: {
      ...common,
      plate: "SAL12A",
      vehicleType: "MOTORCYCLE",
      entryTime: MOTORCYCLE_ENTRY,
      rateId: await rate("MOTORCYCLE"),
    },
  });
  return { car: car.id, motorcycle: motorcycle.id };
}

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

describe("correctExit at the same time as other changes (BR-19, RI-04)", () => {
  it("waits for the lock of the type of the stay closed by mistake, the one entries take", async () => {
    // An entry takes the same lock and keeps it until its transaction ends, so the
    // stays of this test are saved directly, without an entry.
    const holder = await holdLock("CAR");
    let corrected = false;
    const correction = asApp(async (db) => {
      const setup = await setUp(db);
      const { car, motorcycle } = await wrongExitWithoutLocks(db, setup);
      expect(await correct(db, setup, car, motorcycle)).toMatchObject({ ok: true });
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

  it("waits for an exit of the vehicle that left being registered and then writes nothing", async () => {
    const saved = await savedStays();
    try {
      // The exit runs on another connection and holds the stay until it commits.
      let release!: () => void;
      let exited!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const exitDone = new Promise<void>((resolve) => (exited = resolve));
      const exiting = prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
          const result = await registerExit(tx, {
            stayId: saved.leftId,
            userId: saved.administratorId,
            ip: IP,
            now: new Date("2029-01-01T14:30:00.000Z"),
          });
          exited();
          await held;
          return result;
        },
        { timeout: 15_000 },
      );
      await Promise.race([exitDone, exiting]);

      let finished = false;
      const correcting = prisma
        .$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
            return correctExit(tx, {
              stayId: saved.wrongId,
              exitStayId: saved.leftId,
              reason: "La salida era de la otra",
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
        // Both end before the stays are deleted, even if the test failed.
        release();
        await Promise.allSettled([exiting, correcting]);
      }

      expect(await exiting).toMatchObject({ ok: true });
      expect(await correcting).toEqual({ ok: false, reason: "changed" });
      const wrong = await prisma.stay.findUniqueOrThrow({ where: { id: saved.wrongId } });
      expect(wrong.status).toBe("CLOSED");
      expect(await prisma.stay.count({ where: { replacesId: saved.wrongId } })).toBe(0);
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

// A closed stay and an active one saved for real, so another connection sees
// them, from 2029 so they do not fall in any period other tests count. The test
// deletes them at the end, with anything a correction or an exit made.
async function savedStays() {
  const suffix = randomUUID();
  const administrator = await prisma.user.create({
    data: {
      name: "Administrador de la carrera de salidas",
      email: `carrera-salidas-${suffix}@prueba.local`,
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
  const common = {
    vehicleType: "CAR" as const,
    color: "Azul",
    entryTime: new Date("2029-01-01T13:02:00.000Z"),
    entryById: administrator.id,
    rateId: rate.id,
    gracePeriodId: grace.id,
  };
  const wrong = await prisma.stay.create({
    data: {
      ...common,
      plate: "CRZ903",
      status: "CLOSED",
      exitTime: new Date("2029-01-01T14:02:00.000Z"),
      exitById: administrator.id,
    },
  });
  await prisma.receipt.create({
    data: {
      stayId: wrong.id,
      fullMinutes: 60,
      subtotal: 13_800,
      roundingAdjustment: 0,
      total: 13_800,
    },
  });
  const left = await prisma.stay.create({ data: { ...common, plate: "CRZ904" } });
  const stays = { OR: [{ id: { in: [wrong.id, left.id] } }, { replacesId: wrong.id }] };
  return {
    wrongId: wrong.id,
    leftId: left.id,
    administratorId: administrator.id,
    // As the owner, not as parkapp_app, which cannot delete (RI-13).
    async remove() {
      await prisma.auditEvent.deleteMany({ where: { userId: administrator.id } });
      await prisma.receipt.deleteMany({ where: { stay: stays } });
      await prisma.stay.deleteMany({ where: { replacesId: wrong.id } });
      await prisma.stay.deleteMany({ where: { id: { in: [wrong.id, left.id] } } });
      await prisma.gracePeriod.delete({ where: { id: grace.id } });
      await prisma.rate.delete({ where: { id: rate.id } });
      await prisma.user.delete({ where: { id: administrator.id } });
    },
  };
}
