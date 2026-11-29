import { describe, expect, it } from "vitest";
import { type CollectedReceipt, isCollectionPeriod, summarizeCollection } from "./collection.js";

// A day in Bogotá runs from 05:00 UTC to 05:00 UTC the next day (ADR 0008), so
// these exits at 15:00 UTC are at 10:00 a. m. in Bogotá.
function receipt(fields: Partial<CollectedReceipt> & { exitTime: Date }): CollectedReceipt {
  return { vehicleType: "CAR", exitById: 7, total: 1_350, voided: false, ...fields };
}

const ZERO = { amount: 0, vehicles: 0 };

describe("summarizeCollection (FR-20, US-15)", () => {
  it("answers zeros for a day without receipts", () => {
    expect(summarizeCollection({ from: "2031-03-10", to: "2031-03-10", receipts: [] })).toEqual({
      total: ZERO,
      byVehicleType: { CAR: ZERO, MOTORCYCLE: ZERO, BICYCLE: ZERO },
      byOperator: [],
      byDay: [{ day: "2031-03-10", ...ZERO }],
      voided: ZERO,
    });
  });

  it("adds up the receipts of the period in total, by vehicle type, by operator and by day", () => {
    const summary = summarizeCollection({
      from: "2031-03-10",
      to: "2031-03-11",
      receipts: [
        receipt({ exitTime: new Date("2031-03-10T15:00:00.000Z"), exitById: 7, total: 1_350 }),
        receipt({
          vehicleType: "MOTORCYCLE",
          exitTime: new Date("2031-03-10T20:00:00.000Z"),
          exitById: 9,
          total: 7_200,
        }),
        receipt({ exitTime: new Date("2031-03-11T13:00:00.000Z"), exitById: 7, total: 8_500 }),
        receipt({
          vehicleType: "BICYCLE",
          exitTime: new Date("2031-03-11T14:00:00.000Z"),
          exitById: 9,
          total: 350,
        }),
      ],
    });

    expect(summary).toEqual({
      total: { amount: 17_400, vehicles: 4 },
      byVehicleType: {
        CAR: { amount: 9_850, vehicles: 2 },
        MOTORCYCLE: { amount: 7_200, vehicles: 1 },
        BICYCLE: { amount: 350, vehicles: 1 },
      },
      byOperator: [
        { userId: 7, amount: 9_850, vehicles: 2 },
        { userId: 9, amount: 7_550, vehicles: 2 },
      ],
      byDay: [
        { day: "2031-03-10", amount: 8_550, vehicles: 2 },
        { day: "2031-03-11", amount: 8_850, vehicles: 2 },
      ],
      voided: ZERO,
    });
  });

  // BR-08: a stay within the grace period gets a receipt for $0, and it is still
  // a vehicle that left.
  it("counts a $0 receipt within the grace period as a vehicle", () => {
    const summary = summarizeCollection({
      from: "2031-03-10",
      to: "2031-03-10",
      receipts: [
        receipt({ exitTime: new Date("2031-03-10T15:00:00.000Z"), total: 0 }),
        receipt({ exitTime: new Date("2031-03-10T16:00:00.000Z"), total: 1_350 }),
      ],
    });

    expect(summary.total).toEqual({ amount: 1_350, vehicles: 2 });
    expect(summary.byVehicleType.CAR).toEqual({ amount: 1_350, vehicles: 2 });
    expect(summary.byOperator).toEqual([{ userId: 7, amount: 1_350, vehicles: 2 }]);
    expect(summary.byDay).toEqual([{ day: "2031-03-10", amount: 1_350, vehicles: 2 }]);
  });

  // BR-12: a stay voided after its exit keeps its receipt (data model, decision
  // 5). It is not money collected, but the administrator sees it apart (R18).
  it("leaves voided receipts out of every total and shows them apart", () => {
    const summary = summarizeCollection({
      from: "2031-03-10",
      to: "2031-03-10",
      receipts: [
        receipt({ exitTime: new Date("2031-03-10T15:00:00.000Z"), exitById: 7, total: 1_350 }),
        receipt({
          exitTime: new Date("2031-03-10T16:00:00.000Z"),
          exitById: 9,
          total: 8_500,
          voided: true,
        }),
        receipt({
          vehicleType: "MOTORCYCLE",
          exitTime: new Date("2031-03-10T17:00:00.000Z"),
          exitById: 7,
          total: 0,
          voided: true,
        }),
      ],
    });

    expect(summary).toEqual({
      total: { amount: 1_350, vehicles: 1 },
      byVehicleType: { CAR: { amount: 1_350, vehicles: 1 }, MOTORCYCLE: ZERO, BICYCLE: ZERO },
      byOperator: [{ userId: 7, amount: 1_350, vehicles: 1 }],
      byDay: [{ day: "2031-03-10", amount: 1_350, vehicles: 1 }],
      voided: { amount: 8_500, vehicles: 2 },
    });
  });

  it("lists every day of the period in order, also the days without receipts", () => {
    const summary = summarizeCollection({
      from: "2031-02-27",
      to: "2031-03-02",
      receipts: [receipt({ exitTime: new Date("2031-03-01T15:00:00.000Z") })],
    });

    expect(summary.byDay).toEqual([
      { day: "2031-02-27", ...ZERO },
      { day: "2031-02-28", ...ZERO },
      { day: "2031-03-01", amount: 1_350, vehicles: 1 },
      { day: "2031-03-02", ...ZERO },
    ]);
  });

  it("takes the day of each exit in Bogotá, which ends at 05:00 UTC", () => {
    const summary = summarizeCollection({
      from: "2031-03-10",
      to: "2031-03-11",
      receipts: [
        receipt({ exitTime: new Date("2031-03-10T05:00:00.000Z"), total: 100 }),
        receipt({ exitTime: new Date("2031-03-11T04:59:59.999Z"), total: 200 }),
        receipt({ exitTime: new Date("2031-03-11T05:00:00.000Z"), total: 400 }),
        receipt({ exitTime: new Date("2031-03-12T04:59:59.999Z"), total: 800 }),
      ],
    });

    expect(summary.byDay).toEqual([
      { day: "2031-03-10", amount: 300, vehicles: 2 },
      { day: "2031-03-11", amount: 1_200, vehicles: 2 },
    ]);
  });

  it("orders the operators by amount, highest first, and then by user", () => {
    const at = new Date("2031-03-10T15:00:00.000Z");
    const summary = summarizeCollection({
      from: "2031-03-10",
      to: "2031-03-10",
      receipts: [
        receipt({ exitTime: at, exitById: 4, total: 1_000 }),
        receipt({ exitTime: at, exitById: 5, total: 2_000 }),
        receipt({ exitTime: at, exitById: 3, total: 1_000 }),
      ],
    });

    expect(summary.byOperator.map((operator) => operator.userId)).toEqual([5, 3, 4]);
  });

  it("accepts a period of 31 days, one entry per day", () => {
    const summary = summarizeCollection({ from: "2031-03-01", to: "2031-03-31", receipts: [] });

    expect(summary.byDay).toHaveLength(31);
    expect(summary.byDay[0]?.day).toBe("2031-03-01");
    expect(summary.byDay[30]?.day).toBe("2031-03-31");
  });

  // The route validates the period and asks only for the stays that left in it,
  // so these mean a defect: like calculateFee, the function does not guess.
  it.each([
    ["a day that does not exist", "2031-02-29", "2031-03-01", []],
    ["a month without its day", "2031-03", "2031-03-05", []],
    ["a period that ends before it starts", "2031-03-11", "2031-03-10", []],
    ["a period of 32 days", "2031-03-01", "2031-04-01", []],
    [
      "a receipt that left before the period",
      "2031-03-10",
      "2031-03-10",
      [receipt({ exitTime: new Date("2031-03-10T04:59:59.999Z") })],
    ],
    [
      "a receipt that left after the period",
      "2031-03-10",
      "2031-03-10",
      [receipt({ exitTime: new Date("2031-03-11T05:00:00.000Z") })],
    ],
    [
      "a voided receipt that left after the period",
      "2031-03-10",
      "2031-03-10",
      [receipt({ exitTime: new Date("2031-03-11T05:00:00.000Z"), voided: true })],
    ],
    [
      "a receipt with an invalid exit time",
      "2031-03-10",
      "2031-03-10",
      [receipt({ exitTime: new Date("not a date") })],
    ],
  ])("throws a RangeError for %s", (_case, from, to, receipts) => {
    expect(() => summarizeCollection({ from, to, receipts })).toThrow(RangeError);
  });
});

describe("isCollectionPeriod (FR-20)", () => {
  it.each([
    ["one day", "2031-03-10", "2031-03-10"],
    ["31 days", "2031-03-01", "2031-03-31"],
    ["31 days across February of a leap year", "2032-02-01", "2032-03-02"],
  ])("accepts %s", (_case, from, to) => {
    expect(isCollectionPeriod(from, to)).toBe(true);
  });

  it.each([
    ["32 days", "2031-03-01", "2031-04-01"],
    ["a period that ends before it starts", "2031-03-11", "2031-03-10"],
    ["a day that does not exist", "2031-02-29", "2031-03-01"],
    ["a month without its day", "2031-03", "2031-03-05"],
    ["a year without its month and day", "2031-03-01", "2031"],
    ["an empty day", "", "2031-03-10"],
  ])("rejects %s", (_case, from, to) => {
    expect(isCollectionPeriod(from, to)).toBe(false);
  });
});
