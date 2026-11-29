import { normalizePlate } from "../../domain/plate.js";
import type { Prisma, VehicleType } from "../../generated/prisma/client.js";
import { lockVehicleType } from "../capacity/capacity.js";

// Receives the transaction it runs in, like the entry and exit services.
type Db = Prisma.TransactionClient;

interface CorrectStayInput {
  stayId: number;
  // Ignored for a bicycle, which keeps its code (BR-20).
  plate?: string;
  vehicleType: VehicleType;
  color: string;
  brand?: string | null;
  reason: string;
  userId: number;
  ip: string;
  now: Date;
}

export type CorrectStayResult =
  | { ok: true; stayId: number }
  | {
      ok: false;
      reason:
        | "invalidPlate"
        | "notFound"
        | "notActive"
        | "typeChange"
        | "noChanges"
        | "plateActive"
        | "noRate";
    };

// FR-21 for an active stay (BR-17): the administrator corrects the plate, the
// vehicle type, the color or the brand. Nothing is edited in place (BR-12): the
// stay is voided and a replacement takes its place, with the times the server
// registered (BR-16). A bicycle keeps its code and stays a bicycle (BR-20).
export async function correctStay(db: Db, input: CorrectStayInput): Promise<CorrectStayResult> {
  // FR-08 and RI-01: the plate must have the format of the corrected type.
  let correctedPlate: string | null = null;
  if (input.vehicleType !== "BICYCLE") {
    correctedPlate = normalizePlate(input.plate ?? "", input.vehicleType);
    if (correctedPlate === null) {
      return { ok: false, reason: "invalidPlate" };
    }
  }
  const color = input.color.trim();
  const brand = input.brand?.trim() || null;
  // The lock of the replacement's type, the one entries take (BR-19). From here on,
  // no entry or correction of this type runs at the same time: a waiting entry
  // counts the replacement, and the same plate cannot become active twice.
  await lockVehicleType(db, input.vehicleType);
  // Read after the lock: a correction that waited sees the stay another one voided.
  const stay = await db.stay.findUnique({ where: { id: input.stayId } });
  if (stay === null) {
    return { ok: false, reason: "notFound" };
  }
  if (stay.status !== "ACTIVE") {
    return { ok: false, reason: "notActive" };
  }
  // BR-20: a code is not a plate, so a bicycle cannot become a car or a motorcycle,
  // nor the other way around: the vehicle would need a new entry.
  if ((input.vehicleType === "BICYCLE") !== (stay.vehicleType === "BICYCLE")) {
    return { ok: false, reason: "typeChange" };
  }
  const plate = correctedPlate ?? stay.plate;
  if (
    plate === stay.plate &&
    input.vehicleType === stay.vehicleType &&
    color === stay.color &&
    brand === stay.brand
  ) {
    return { ok: false, reason: "noChanges" };
  }
  // RI-02: the corrected plate cannot be active in another stay.
  const active = await db.stay.findFirst({
    where: { plate, status: "ACTIVE", id: { not: stay.id } },
  });
  if (active !== null) {
    return { ok: false, reason: "plateActive" };
  }
  // BR-11 and RI-06: a new type takes its rate in force at the original entry,
  // not the current one. The grace period and the cap do not depend on the type.
  let rateId = stay.rateId;
  if (input.vehicleType !== stay.vehicleType) {
    const rate = await db.rate.findFirst({
      where: {
        vehicleType: input.vehicleType,
        validFrom: { lte: stay.entryTime },
        OR: [{ validTo: null }, { validTo: { gt: stay.entryTime } }],
      },
    });
    if (rate === null) {
      return { ok: false, reason: "noRate" };
    }
    rateId = rate.id;
  }
  // RI-04: only an active stay is voided. An exit or a correction of another type
  // that got there first leaves nothing to update, and this one stops here.
  const voided = await db.stay.updateMany({
    where: { id: stay.id, status: "ACTIVE" },
    data: {
      status: "VOIDED",
      voidedAt: input.now,
      voidedById: input.userId,
      voidReason: input.reason,
    },
  });
  if (voided.count === 0) {
    return { ok: false, reason: "notActive" };
  }
  // RI-19: the replacement points to the voided stay and keeps its entry time and
  // the user who registered the entry. Spaces are not checked: the vehicle is
  // already inside (BR-19).
  const replacement = await db.stay.create({
    data: {
      plate,
      vehicleType: input.vehicleType,
      color,
      brand,
      entryTime: stay.entryTime,
      entryById: stay.entryById,
      rateId,
      gracePeriodId: stay.gracePeriodId,
      periodCapId: stay.periodCapId,
      replacesId: stay.id,
    },
  });
  await db.auditEvent.create({
    data: {
      action: "STAY_CORRECTED",
      userId: input.userId,
      entity: "estadia",
      entityId: replacement.id,
      ip: input.ip,
      occurredAt: input.now,
    },
  });
  return { ok: true, stayId: replacement.id };
}
