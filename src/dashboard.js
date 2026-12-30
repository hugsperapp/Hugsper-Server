import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import { backupStatus, filesIn, freeSpace } from "./backup.js";

/**
 * How the server is doing, for whoever runs it. Read on this computer only, through the tray app (see `control.js`).
 * Numbers and states only: no names, messages, pictures, health, or places.
 */
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** Keeps the last things that went wrong since the start, as they are written to the log. */
export function keepErrors(most = 20) {
  const errors = [], write = console.error.bind(console);
  console.error = (...parts) => {
    write(...parts);
    const text = format(...parts).replaceAll(homedir(), "~").slice(0, 300);
    // The same thing again and again is one line, with the last time.
    if (errors[0]?.text === text) errors.shift();
    errors.unshift({ at: Date.now(), text });
    errors.length = Math.min(errors.length, most);
  };
  return errors;
}

/** Whether a server of ours answers at this address. Null when there is no address. */
async function answers(address) {
  if (!address) return null;
  try {
    const response = await fetch(`${address}/health`, { signal: AbortSignal.timeout(6_000) });
    return { address, ok: response.ok };
  } catch {
    return { address, ok: false };
  }
}

export async function readDashboard({ db, dataDir, reach, status, errors, startedAt }) {
  const count = (sql) => db.prepare(sql).get().count;
  const [home, away] = await Promise.all([answers(reach.home?.()), answers(reach.away)]);
  const size = filesIn(dataDir, (name, top) => top && name === "desktop")
    .reduce((sum, path) => { try { return sum + statSync(join(dataDir, path)).size; } catch { return sum; } }, 0);
  const { success = null, error = null } = backupStatus(dataDir);
  return {
    version, startedAt, home, away,
    push: status(),
    free: freeSpace(dataDir), size,
    backup: { success, error },
    people: count("SELECT count(*) AS count FROM users"),
    rooms: count("SELECT count(*) AS count FROM rooms"),
    errors,
  };
}
