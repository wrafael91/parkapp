import { calculateFee } from "../../domain/fee.js";
import type { Prisma } from "../../generated/prisma/client.js";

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
  const closedByMistake = await db.stay.findUniqueOrThrow({ where: { id: input.stayId } });
  const left = await db.stay.findUniqueOrThrow({
    where: { id: input.exitStayId },
    include: { rate: true, gracePeriod: true, periodCap: true },
  });
  if (closedByMistake.exitTime === null || closedByMistake.exitById === null) {
    throw new Error("The stay closed by mistake has no exit");
  }
  const exitTime = closedByMistake.exitTime;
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
