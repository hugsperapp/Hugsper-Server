import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { config } from "./config.js";
import { databasePath } from "./names.js";

/**
 * Recordings from an earlier version, which had a function that is gone. The server keeps them and never deletes them by itself,
 * except with the account of the person who made them. This file runs only when somebody starts it:
 *
 *   DATA_DIR=<data folder> node src/recordings.js               says what is there, in numbers, and changes nothing
 *   DATA_DIR=<data folder> node src/recordings.js --delete=12   deletes all of it for good, if there are exactly 12 recordings
 *
 * The tables stay, empty. `sos_outside` has the same beginning, but belongs to everyday news and is not touched.
 */
const TABLES = { recordings: "sos", pieces: "sos_segments", places: "sos_places", touches: "sos_felt", contacts: "sos_contacts" };

function filesIn(folder) {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true }).map((name) => statSync(join(folder, String(name)))).filter((item) => item.isFile());
}

export function countRecordings(db, dataDir) {
  const count = (sql) => Number(db.prepare(sql).get().n);
  const has = (table) => count(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '${table}'`) > 0;
  const found = Object.fromEntries(Object.entries(TABLES).map(([name, table]) => [name, has(table) ? count(`SELECT count(*) AS n FROM ${table}`) : 0]));
  const files = filesIn(join(dataDir, "sos"));
  return {
    ...found,
    practices: found.recordings ? count("SELECT count(*) AS n FROM sos WHERE practice = 1") : 0,
    people: found.recordings ? count("SELECT count(DISTINCT user_id) AS n FROM sos") : 0,
    events: count("SELECT count(*) AS n FROM events WHERE type LIKE 'sos.%'"),
    files: files.length, megabytes: Math.round(files.reduce((sum, file) => sum + file.size, 0) / 100_000) / 10,
  };
}

/** Deletes everything that `countRecordings` counts, if there are `expected` recordings. */
export function deleteRecordings(db, dataDir, expected) {
  const found = countRecordings(db, dataDir);
  if (found.recordings !== expected) throw new Error(`There are ${found.recordings} recordings, not ${expected}. Nothing was deleted.`);
  // Overwrites what is deleted, so that it is not left in free places of the database.
  db.exec("PRAGMA secure_delete = ON; BEGIN IMMEDIATE");
  try {
    // The recordings last, because the other rows belong to them.
    for (const name of ["pieces", "places", "touches", "contacts", "recordings"]) if (found[name]) db.exec(`DELETE FROM ${TABLES[name]}`);
    db.exec("DELETE FROM events WHERE type LIKE 'sos.%'; COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  rmSync(join(dataDir, "sos"), { recursive: true, force: true });
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return found;
}

function run(wish) {
  const path = databasePath(config.dataDir);
  if (!existsSync(path)) throw new Error("There is no database in this folder. Set DATA_DIR to the data folder of the server.");
  const expected = /^--delete=(\d+)$/.exec(wish ?? "")?.[1];
  if (wish && expected == null) throw new Error("Use --delete=<number of recordings>, or nothing to only count.");
  const db = new DatabaseSync(path, { readOnly: expected == null });
  try {
    db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON");
    const found = expected == null ? countRecordings(db, config.dataDir) : deleteRecordings(db, config.dataDir, Number(expected));
    console.log(expected == null ? "Found, and not changed:" : "Deleted:");
    for (const [name, value] of Object.entries(found)) console.log(`  ${name}: ${value}`);
    if (expected == null && found.recordings + found.files + found.events + found.contacts) console.log(`To delete all of it for good: --delete=${found.recordings}`);
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { run(process.argv[2]); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
