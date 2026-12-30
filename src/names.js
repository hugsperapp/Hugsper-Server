import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** `HUGSPER_NAME`, or `SOULBEAT_NAME` from before the server was renamed. */
export const setting = (name, env = process.env) => env[`HUGSPER_${name}`] ?? env[`SOULBEAT_${name}`];

/** The database in a data folder. One from before the rename is found too. */
export const DATABASE = "hugsper.sqlite", OLD_DATABASE = "soulbeat.sqlite";
export function databasePath(dataDir) {
  const next = join(dataDir, DATABASE), old = join(dataDir, OLD_DATABASE);
  return !existsSync(next) && existsSync(old) ? old : next;
}

/**
 * What the server hands to apps as long as one of them may still be the one from before the rename: `soulbeat://` links,
 * and `soulbeat` as the answer of the health check, which that app insists on. When every device has the new app, add
 * `"newNames": true` to `settings.json` in the data folder. It counts at once.
 */
export function appName(dataDir) {
  try { return JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).newNames === true ? "hugsper" : "soulbeat"; } catch { return "soulbeat"; }
}
/** Both mean a server of this kind. */
export const isService = (value) => value === "hugsper" || value === "soulbeat";
