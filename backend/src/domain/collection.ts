import { bogotaDay, bogotaDayOf, isCalendarDay } from "./bogota-day.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
// FR-20: a period of 1 to 31 days, so any month fits in one summary.
export const MAX_COLLECTION_DAYS = 31;

// Same values as VehicleType in Prisma; the domain does not import Prisma.
export type CollectionVehicleType = "CAR" | "MOTORCYCLE" | "BICYCLE";

// The receipt of a stay that left in the period. A stay voided after its exit
// keeps its exit and its receipt (data model, decision 5): it comes as voided.
export interface CollectedReceipt {
  vehicleType: CollectionVehicleType;
  exitTime: Date;
  // Who registered the exit (salida_por_id), the one who received the money.
  exitById: number;
  total: number;
  voided: boolean;
}

// Vehicles are receipts, the $0 ones within the grace period included (BR-08).
export interface Collected {
  amount: number;
  vehicles: number;
}

export interface CollectionInput {
  // Days in Bogotá, as AAAA-MM-DD, both included.
  from: string;
  to: string;
  receipts: CollectedReceipt[];
}

export interface CollectionSummary {
  total: Collected;
  byVehicleType: Record<CollectionVehicleType, Collected>;
  // Only the users who registered an exit, highest amount first.
  byOperator: (Collected & { userId: number })[];
  // Every day of the period, in order, also the days without receipts.
  byDay: (Collected & { day: string })[];
  // BR-12: voided receipts add to nothing else (R18).
  voided: Collected;
}

// The number of days from `from` to `to`, both included: 0 or less if `to`
// comes first.
function periodLength(from: string, to: string): number {
  return (bogotaDay(to).gte.getTime() - bogotaDay(from).gte.getTime()) / MS_PER_DAY + 1;
}

// FR-20: two calendar days, in order, at most 31 days apart, both included.
export function isCollectionPeriod(from: string, to: string): boolean {
  if (!isCalendarDay(from) || !isCalendarDay(to)) return false;
  const length = periodLength(from, to);
  return length >= 1 && length <= MAX_COLLECTION_DAYS;
}

// FR-20 and US-15: the money and the vehicles of a period, counted by the day
// of the exit in Bogotá. Pure function: it does not use Prisma or read the clock
// (docs/arquitectura.md, 5.1). The caller passes only the receipts of the
// stays that left in the period; a vehicle still inside has no receipt.
export function summarizeCollection({ from, to, receipts }: CollectionInput): CollectionSummary {
  if (!isCollectionPeriod(from, to)) {
    throw new RangeError("The period must be 1 to 31 calendar days, from AAAA-MM-DD to AAAA-MM-DD");
  }
  const start = bogotaDay(from).gte.getTime();
  const byDay = new Map<string, Collected>();
  for (let day = 0; day < periodLength(from, to); day++) {
    byDay.set(bogotaDayOf(new Date(start + day * MS_PER_DAY)), none());
  }

  const total = none();
  const byVehicleType = { CAR: none(), MOTORCYCLE: none(), BICYCLE: none() };
  const byOperator = new Map<number, Collected>();
  const voided = none();
  for (const receipt of receipts) {
    const day = byDay.get(bogotaDayOf(receipt.exitTime));
    if (day === undefined) {
      throw new RangeError("Every receipt must belong to a stay that left in the period");
    }
    if (receipt.voided) {
      add(voided, receipt.total);
      continue;
    }
    add(total, receipt.total);
    add(byVehicleType[receipt.vehicleType], receipt.total);
    add(day, receipt.total);
    const operator = byOperator.get(receipt.exitById) ?? none();
    add(operator, receipt.total);
    byOperator.set(receipt.exitById, operator);
  }

  return {
    total,
    byVehicleType,
    byOperator: [...byOperator]
      .map(([userId, collected]) => ({ userId, ...collected }))
      .sort((a, b) => b.amount - a.amount || a.userId - b.userId),
    byDay: [...byDay].map(([day, collected]) => ({ day, ...collected })),
    voided,
  };
}

function none(): Collected {
  return { amount: 0, vehicles: 0 };
}

function add(collected: Collected, total: number): void {
  collected.amount += total;
  collected.vehicles += 1;
}
