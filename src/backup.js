import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { copyFile, link, utimes } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { databasePath, DATABASE } from "./names.js";

/**
 * A copy of the data folder, made once a day while the server runs.
 *
 * The database is written by SQLite itself (`VACUUM INTO`), so it is whole even while people use the server. Files that have
 * not changed since the backup before are linked to it and take no space again. `data-key` is never part of a backup:
 * without it, what people shared cannot be read from a backup that falls into other hands.
 *
 * `settings.json` may hold `"backupFolder"` (a whole path) and `"backups"` (how many are kept, 7 if nothing is said).
 */
const DAY = 24 * 60 * 60_000, HOUR = 60 * 60_000;
const KEPT = 7;
/** A backup never leaves less than this on the disk. */
const RESERVE = 2_000_000_000;
const STATUS = "backup-status.json";
const NAME = /^hugsper-\d{8}-\d{6}$/, UNFINISHED = /^hugsper-\d{8}-\d{6}\.partial$/;
/** Not part of a backup: the key, the database (copied by SQLite), the window of the tray app, and notes of this computer. */
const LEFT_OUT = (name, top) => name === "data-key" || (top && (/\.sqlite(-wal|-shm|-journal)?$/.test(name) || ["desktop", "server.log", "public-address", "reports-seen.json", STATUS].includes(name)));

export function backupSettings(dataDir) {
  let settings = {};
  try { settings = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")) ?? {}; } catch { /* nothing chosen */ }
  const chosen = typeof settings.backupFolder === "string" && settings.backupFolder.trim() ? settings.backupFolder : null;
  const keep = Number.isInteger(settings.backups) && settings.backups >= 1 ? Math.min(60, settings.backups) : KEPT;
  return { folder: chosen ?? join(dirname(resolve(dataDir)), `${basename(resolve(dataDir))} Backups`), keep };
}

export function backupStatus(dataDir) {
  try { return JSON.parse(readFileSync(join(dataDir, STATUS), "utf8")); } catch { return {}; }
}

/** All files under `folder`, as paths from there. Links are not followed. */
export function filesIn(folder, leftOut = () => false, from = "") {
  let entries;
  try { entries = readdirSync(join(folder, from), { withFileTypes: true }); } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries.filter((entry) => !leftOut(entry.name, !from)).flatMap((entry) => {
    const path = from ? join(from, entry.name) : entry.name;
    if (entry.isDirectory()) return filesIn(folder, leftOut, path);
    return entry.isFile() ? [path] : [];
  });
}

const sizeOf = (path) => { try { return statSync(path); } catch { return null; } };
export const freeSpace = (folder) => { const disk = statfsSync(folder); return disk.bavail * disk.bsize; };

function prepare(folder, dataDir) {
  if (!isAbsolute(folder)) throw new Error("The backup folder has to be a whole path, such as /Volumes/Backup/Hugsper.");
  const inside = relative(resolve(dataDir), resolve(folder));
  if (!inside || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside))) throw new Error("The backup folder must not be inside the data folder.");
  // Only the last step is made: a disk that is not there must not become a folder on this one.
  if (!existsSync(dirname(folder))) throw new Error(`The folder ${dirname(folder)} is not there. Is the disk connected?`);
  try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
}

/** Makes one backup and removes those that are too old. Throws when it cannot. */
export async function backUp({ db, dataDir, now = Date.now(), free = freeSpace, reserve = RESERVE }) {
  const { folder, keep } = backupSettings(dataDir);
  prepare(folder, dataDir);
  for (const name of readdirSync(folder).filter((name) => UNFINISHED.test(name))) rmSync(join(folder, name), { recursive: true, force: true });
  const kept = () => readdirSync(folder).filter((name) => NAME.test(name)).sort();
  const before = kept().at(-1);
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const name = `hugsper-${stamp}`, target = join(folder, `${name}.partial`);

  const files = filesIn(dataDir, LEFT_OUT).map((path) => {
    const at = sizeOf(join(dataDir, path)), old = before && sizeOf(join(folder, before, path));
    const same = Boolean(at && old) && at.size === old.size && Math.abs(at.mtimeMs - old.mtimeMs) < 2;
    return at && { path, at, same };
  }).filter(Boolean);
  const database = databasePath(dataDir);
  const needed = (sizeOf(database)?.size ?? 0) + (sizeOf(`${database}-wal`)?.size ?? 0) + files.reduce((sum, file) => sum + (file.same ? 0 : file.at.size), 0);
  // Old backups make room, but the newest one stays.
  for (const old of kept().slice(0, -1)) {
    if (free(folder) - needed >= reserve) break;
    rmSync(join(folder, old), { recursive: true, force: true });
  }
  if (free(folder) - needed < reserve) throw new Error("There is not enough free space for a backup.");

  try {
    mkdirSync(target, { mode: 0o700 });
    // The database first: a file that arrives later is only one too many.
    db.prepare("VACUUM INTO ?").run(join(target, DATABASE));
    chmodSync(join(target, DATABASE), 0o600);
    for (const { path, at, same } of files) {
      const to = join(target, path);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      try {
        if (same) {
          try { await link(join(folder, before, path), to); continue; } catch { /* this disk has no links */ }
        }
        await copyFile(join(dataDir, path), to);
        await utimes(to, at.atime, at.mtimeMs / 1000);
      } catch (error) {
        // Deleted while the backup ran.
        if (error.code !== "ENOENT" || existsSync(join(dataDir, path))) throw error;
      }
    }
    renameSync(target, join(folder, name));
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
  for (const old of kept().slice(0, -keep)) rmSync(join(folder, old), { recursive: true, force: true });
  return { path: join(folder, name) };
}

/** Looks every hour whether a day has passed since the last backup. After a failure it tries again an hour later. */
export function createBackups({ db, dataDir, now = Date.now, onChange = () => {}, ...options }) {
  let running = null;
  const due = () => now() - (backupStatus(dataDir).success ?? 0) >= DAY;

  async function once() {
    const status = { ...backupStatus(dataDir), at: now(), folder: backupSettings(dataDir).folder };
    try {
      await backUp({ db, dataDir, now: status.at, ...options });
      Object.assign(status, { success: status.at, error: null });
    } catch (error) {
      status.error = error.message;
      console.error("The backup failed:", error.message);
    }
    try { writeFileSync(join(dataDir, STATUS), JSON.stringify(status), { mode: 0o600 }); } catch { /* the disk is full */ }
    onChange(status);
    return status;
  }
  const run = () => (running ??= once().finally(() => { running = null; }));

  function start(first = 60_000) {
    onChange(backupStatus(dataDir));
    const look = () => { if (due()) void run(); };
    setTimeout(look, first).unref();
    setInterval(look, HOUR).unref();
  }

  return { run, start, due };
}
