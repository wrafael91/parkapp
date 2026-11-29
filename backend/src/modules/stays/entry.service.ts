import { normalizePlate } from "../../domain/plate.js";
import type { Prisma, VehicleType } from "../../generated/prisma/client.js";
import { lockVehicleType } from "../capacity/capacity.js";

// Receives the transaction it runs in, like the session service.
type Db = Prisma.TransactionClient;

interface RegisterEntryInput {
  // Ignored for a bicycle, which has no plate: the system gives it a code (BR-20).
  plate?: string;
  vehicleType: VehicleType;
  color: string;
  brand?: string;
  userId: number;
  ip: string;
  now: Date;
}

export type RegisterEntryResult =
  | { ok: true; stayId: number }
  | { ok: false; reason: "invalidPlate" | "plateActive" | "noCapacity" | "noRate" };

// The values stored in the database (schema.prisma), for the audit log.
const VEHICLE_TYPE_VALUES: Record<VehicleType, string> = {
  CAR: "CARRO",
  MOTORCYCLE: "MOTO",
  BICYCLE: "BICICLETA",
};

// FR-07 and BR-02. The server assigns the entry time and the user (BR-16).
export async function registerEntry(
  db: Db,
  input: RegisterEntryInput,
): Promise<RegisterEntryResult> {
  // FR-08 for cars and motorcycles. A bicycle has no plate (BR-20).
  let plate: string | null = null;
  if (input.vehicleType !== "BICYCLE") {
    plate = normalizePlate(input.plate ?? "", input.vehicleType);
    if (plate === null) {
      return { ok: false, reason: "invalidPlate" };
    }
  }
  const color = input.color.trim();
  const brand = input.brand?.trim() || null;
  // BR-19: entries of the same vehicle type run one at a time from here until the
  // transaction ends, so the count below cannot miss a vehicle that another entry is
  // registering. Taking the lock before BR-03 also turns two simultaneous entries
  // of the same plate into one entry and one cloned-plate rejection.
  await lockVehicleType(db, input.vehicleType);
  // BR-03: a plate that is already inside may be a cloned plate. The attempt is
  // recorded with the rejected vehicle, which no stay keeps (FR-09). A bicycle's
  // code is new, so it cannot be inside.
  const active =
    plate === null ? null : await db.stay.findFirst({ where: { plate, status: "ACTIVE" } });
  if (active !== null) {
    await db.auditEvent.create({
      data: {
        action: "ENTRY_REJECTED_ACTIVE_PLATE",
        userId: input.userId,
        entity: "estadia",
        entityId: active.id,
        detail: { tipo_vehiculo: VEHICLE_TYPE_VALUES[input.vehicleType], color, marca: brand },
        ip: input.ip,
        occurredAt: input.now,
      },
    });
    return { ok: false, reason: "plateActive" };
  }
  // BR-19: free spaces are the current spaces of the type minus its active stays;
  // closed and voided stays do not count. A type without spaces has no limit. The
  // rejection is recorded with the rejected vehicle, which no stay keeps.
  const capacity = await db.capacity.findFirst({
    where: { vehicleType: input.vehicleType, validTo: null },
  });
  if (capacity !== null) {
    const inside = await db.stay.count({
      where: { vehicleType: input.vehicleType, status: "ACTIVE" },
    });
    if (inside >= capacity.spaces) {
      await db.auditEvent.create({
        data: {
          action: "ENTRY_REJECTED_NO_CAPACITY",
          userId: input.userId,
          entity: "cupo",
          entityId: capacity.id,
          detail: { placa: plate, color, marca: brand, dentro: inside },
          ip: input.ip,
          occurredAt: input.now,
        },
      });
      return { ok: false, reason: "noCapacity" };
    }
  }
  // BR-11 and RI-06: the stay keeps the rate, the grace period and the cap in force now.
  const current = {
    validFrom: { lte: input.now },
    OR: [{ validTo: null }, { validTo: { gt: input.now } }],
  };
  // BR-10: the administrator sets the rate of each type. Bicycles have none until
  // then, so their entries are rejected instead of failing.
  const rate = await db.rate.findFirst({
    where: { vehicleType: input.vehicleType, ...current },
  });
  if (rate === null) {
    return { ok: false, reason: "noRate" };
  }
  const gracePeriod = await db.gracePeriod.findFirstOrThrow({ where: current });
  // BR-18: the cap may be off. Then the stay keeps no cap and is charged by the minute.
  const periodCap = await db.periodCap.findFirst({ where: current });
  const stay = await db.stay.create({
    data: {
      plate: plate ?? (await nextBicycleCode(db)),
      vehicleType: input.vehicleType,
      color,
      brand,
      entryTime: input.now,
      entryById: input.userId,
      rateId: rate.id,
      gracePeriodId: gracePeriod.id,
      periodCapId: periodCap?.id ?? null,
    },
  });
  await db.auditEvent.create({
    data: {
      action: "ENTRY_REGISTERED",
      userId: input.userId,
      entity: "estadia",
      entityId: stay.id,
      ip: input.ip,
      occurredAt: input.now,
    },
  });
  return { ok: true, stayId: stay.id };
}

// RI-22: B and the next number of the sequence, in order of arrival, since the lock
// of bicycles is held. It is taken after every check, so a rejected entry spends no
// number, and the sequence never gives one back.
async function nextBicycleCode(db: Db): Promise<string> {
  const [row] = await db.$queryRaw<{ number: number }[]>`
    SELECT nextval('codigo_bicicleta_seq')::integer AS number
  `;
  return `B${row!.number}`;
}
