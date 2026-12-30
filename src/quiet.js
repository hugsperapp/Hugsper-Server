/** Whether it is a time at which this person wants no noise. The app sends its quiet hours. The same hour twice means always. */
export function isQuiet(saved, at) {
  try {
    const { from, until, zone } = JSON.parse(saved);
    const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: zone }).format(at));
    return from === until || (from < until ? hour >= from && hour < until : hour >= from || hour < until);
  } catch { return false; }
}

/** What the app sends, checked and ready to be saved. */
export function quietText(quiet) {
  const isHour = (value) => Number.isInteger(value) && value >= 0 && value < 24;
  return quiet && isHour(quiet.from) && isHour(quiet.until) ? JSON.stringify({ from: quiet.from, until: quiet.until, zone: String(quiet.zone || "UTC").slice(0, 60) }) : null;
}
