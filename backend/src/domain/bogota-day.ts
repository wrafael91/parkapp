const MS_PER_DAY = 24 * 60 * 60 * 1000;
const CALENDAR_DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

// A calendar day that exists, as AAAA-MM-DD: 2026-02-30 is not one. The format
// is checked first, so an invalid date never reaches toISOString, which would
// throw a RangeError.
export function isCalendarDay(day: string): boolean {
  if (!CALENDAR_DAY.test(day)) return false;
  const date = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
}

// ADR 0008, update of November 15: Colombia is on UTC-5 all year, so a day in
// Bogotá runs from 05:00 UTC to 05:00 UTC the next day. The range is compared
// with the UTC columns, without depending on the time zone of the session.
export function bogotaDay(day: string) {
  const start = new Date(`${day}T00:00:00.000-05:00`);
  return { gte: start, lt: new Date(start.getTime() + MS_PER_DAY) };
}
