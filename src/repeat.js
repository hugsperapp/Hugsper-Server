const DAY = 24 * 60 * 60 * 1000;
const UNITS = new Set(["day", "weekdays", "week", "month", "year"]);

/** `{ unit, every }`, or null for a one-time reminder. Undefined if it makes no sense. */
export function parseRepeat(value) {
  if (value == null || value.unit === "none") return null;
  const every = value.unit === "day" ? Number(value.every ?? 1) : 1;
  if (!UNITS.has(value.unit) || !Number.isInteger(every) || every < 1 || every > 365) return undefined;
  return { unit: value.unit, every };
}

export function validTimeZone(name) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

function clock(time, timeZone) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  });
  const part = Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
}

/** The moment when clocks in the time zone show this, also around daylight saving changes. */
function momentOf(wall, timeZone) {
  let time = wall;
  for (let round = 0; round < 3; round += 1) time += wall - clock(time, timeZone);
  return time;
}

/**
 * The first time after `after` in a series that starts at `anchor`.
 * It counts on the calendar, so 9:00 stays 9:00, and the 31st becomes the last day of a short month.
 */
export function nextTime({ anchor, repeat, timeZone }, after) {
  const base = Math.floor(anchor / 1000) * 1000;
  const start = clock(base, timeZone);
  const at = (step) => {
    if (repeat.unit === "month" || repeat.unit === "year") {
      const date = new Date(start);
      const month = date.getUTCMonth() + step * (repeat.unit === "year" ? 12 : 1);
      const lastDay = new Date(Date.UTC(date.getUTCFullYear(), month + 1, 0)).getUTCDate();
      return Date.UTC(date.getUTCFullYear(), month, Math.min(date.getUTCDate(), lastDay)) + (start % DAY);
    }
    return start + step * DAY * (repeat.unit === "week" ? 7 : repeat.unit === "day" ? repeat.every : 1);
  };
  const length = { month: 32 * DAY, year: 367 * DAY, week: 7 * DAY, weekdays: DAY, day: repeat.every * DAY }[repeat.unit];
  for (let step = Math.max(0, Math.floor((after - base) / length) - 1); ; step += 1) {
    const wall = at(step);
    if (repeat.unit === "weekdays" && [0, 6].includes(new Date(wall).getUTCDay())) continue;
    const time = momentOf(wall, timeZone);
    if (time > after) return time;
  }
}
