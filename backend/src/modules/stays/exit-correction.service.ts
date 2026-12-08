import { calculateFee } from "../../domain/fee.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { lockVehicleType } from "../capacity/capacity.js";

// Receives the transaction it runs in, like the entry and exit services.
type Db = Prisma.TransactionClient;

interface CorrectExitInput {
  // The stay the exit was registered to by mistake: its vehicle is still inside.
  stayId: number;
  // The stay of the vehicle that really left.
  exitStayId: number;
  reason: string;
  userId: number;
  ip: string;
  now: Date;
}

export type CorrectExitResult =
  | { ok: true; stayId: number; receiptId: number }
  | { ok: false; reason: "notFound" | "changed" | "laterEntry" | "plateActive" };

// FR-22 (BR-17): an exit registered to the wrong stay. The stay closed by mistake
// is voided and replaced by an active one with the same entry, and the stay of
// the vehicle that left is closed with that exit and a new receipt. Nothing is
// edited in place (BR-12), and no time is typed (BR-16).
export async function correctExit(db: Db, input: CorrectExitInput): Promise<CorrectExitResult> {
  const wrong = await db.stay.findUnique({ where: { id: input.stayId } });
  if (wrong === null) {
    return { ok: false, reason: "notFound" };
  }
  // The lock of the replacement's type, the one entries take (BR-19): its vehicle
  // is inside again, so a waiting entry counts it, and its plate cannot become
  // active twice. Spaces are not checked: the vehicle never left.
  await lockVehicleType(db, wrong.vehicleType);
  // RI-04: both stays are held until the end, so an exit, a void or a correction
  // of either one waits, and this one sees them as they are now.
  await db.$queryRaw`SELECT id FROM estadia WHERE id IN (${input.stayId}, ${input.exitStayId}) ORDER BY id FOR UPDATE`;
  const closedByMistake = await db.stay.findUniqueOrThrow({ where: { id: input.stayId } });
  const left = await db.stay.findUnique({
    where: { id: input.exitStayId },
    include: { rate: true, gracePeriod: true, periodCap: true },
  });
  if (left === null) {
    return { ok: false, reason: "notFound" };
  }
  if (
    closedByMistake.status !== "CLOSED" ||
    closedByMistake.exitTime === null ||
    closedByMistake.exitById === null ||
    left.status !== "ACTIVE"
  ) {
    return { ok: false, reason: "changed" };
  }
  const exitTime = closedByMistake.exitTime;
  // RI-05: the vehicle that left must have entered before that exit.
  if (left.entryTime > exitTime) {
    return { ok: false, reason: "laterEntry" };
  }
  // RI-02: the plate of the vehicle that is inside cannot be active in another
  // stay. It cannot be the stay that closes now: both were active at the same
  // time before the exit.
  const active = await db.stay.findFirst({
    where: { plate: closedByMistake.plate, status: "ACTIVE" },
  });
  if (active !== null) {
    return { ok: false, reason: "plateActive" };
  }
  // BR-11: the vehicle that left is charged with its rate, grace period and cap,
  // the ones in force at its entry, up to that exit. The fee is calculated before
  // writing: a RangeError leaves everything as it was.
  const fee = calculateFee({
    entryTime: left.entryTime,
    exitTime,
    valuePerMinute: left.rate.valuePerMinute,
    gracePeriodMinutes: left.gracePeriod.minutes,
    periodCap: left.periodCap,
  });
  // The stay closed by mistake keeps its exit and its receipt, which is void
  // because its stay is (data model, decision 5).
  await db.stay.update({
    where: { id: closedByMistake.id },
    data: {
      status: "VOIDED",
      voidedAt: input.now,
      voidedById: input.userId,
      voidReason: input.reason,
    },
  });
  // RI-19: its replacement is active, with the same entry and the user who
  // registered it.
  const replacement = await db.stay.create({
    data: {
      plate: closedByMistake.plate,
      vehicleType: closedByMistake.vehicleType,
      color: closedByMistake.color,
      brand: closedByMistake.brand,
      entryTime: closedByMistake.entryTime,
      entryById: closedByMistake.entryById,
      rateId: closedByMistake.rateId,
      gracePeriodId: closedByMistake.gracePeriodId,
      periodCapId: closedByMistake.periodCapId,
      replacesId: closedByMistake.id,
    },
  });
  // RI-04: closing an active stay is an exit, not a correction: it takes the exit
  // the server registered and the user who registered it, the one who received
  // the money (BR-16).
  await db.stay.update({
    where: { id: left.id },
    data: { status: "CLOSED", exitTime, exitById: closedByMistake.exitById },
  });
  // RI-11 and RI-12: its receipt is new, with the next number.
  const receipt = await db.receipt.create({ data: { stayId: left.id, ...fee } });
  await db.auditEvent.create({
    data: {
      action: "STAY_CORRECTED",
      userId: input.userId,
      entity: "estadia",
      entityId: replacement.id,
      detail: { estadia_cerrada: left.id },
      ip: input.ip,
      occurredAt: input.now,
    },
  });
  return { ok: true, stayId: replacement.id, receiptId: receipt.id };
}
