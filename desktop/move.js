import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, mkdirSync, openSync, readSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATABASE, OLD_DATABASE, setting } from "../src/names.js";
import { openVault } from "../src/vault.js";

/** A folder that has one of these is in use by a server, and nothing may be copied over it. */
const isDatabase = (name) => name === DATABASE || name === OLD_DATABASE || name === "data-key";
const isServerFile = (name) => isDatabase(name) || name === "server-key" || name === "settings.json" || /^AuthKey_\w+\.p8$/.test(name);

/** The names in a folder, or null when there is none. A folder that cannot be read is an error, never an empty one. */
function namesIn(folder) {
  try { return readdirSync(folder); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** The app before the rename keeps a link here while it runs, which ends in its process number. */
function isOpen(folder) {
  let lock;
  try { lock = readlinkSync(join(folder, "desktop", "SingletonLock")); } catch { return false; }
  const pid = Number(lock.split("-").at(-1));
  return Number.isInteger(pid) && pid > 0 && isAlive(pid);
}

/** Everything to copy. Links are followed. The window's own files stay behind, except for the choices in the menu. */
function filesIn(folder, inside = "", found = []) {
  for (const name of readdirSync(join(folder, inside)).sort()) {
    const path = inside ? `${inside}/${name}` : name;
    if (inside === "desktop" && name !== "choices.json") continue;
    const info = statSync(join(folder, path));
    if (info.isDirectory()) {
      found.push({ path, folder: true, mode: info.mode & 0o777 });
      filesIn(folder, path, found);
    } else if (info.isFile()) found.push({ path, mode: info.mode & 0o777, size: info.size, changed: info.mtimeMs });
  }
  return found;
}

function fingerprint(path) {
  const hash = createHash("sha256"), part = Buffer.alloc(1 << 20), file = openSync(path, "r");
  try {
    for (let count; (count = readSync(file, part, 0, part.length, null)) > 0;) hash.update(part.subarray(0, count));
  } finally { closeSync(file); }
  return hash.digest("hex");
}

/** The copied database has to be whole, and the copied key has to open it. */
function checkDatabase(folder) {
  const names = readdirSync(folder), name = [DATABASE, OLD_DATABASE].find((one) => names.includes(one));
  if (!name) return;
  const db = new DatabaseSync(join(folder, name));
  try {
    if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw new Error("The database is damaged.");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").get()) return;
    const sealed = db.prepare("SELECT payload FROM events WHERE substr(payload, 1, 4) = 'sb1:' ORDER BY revision DESC LIMIT 1").get();
    if (!sealed) return;
    if (!names.includes("data-key") && !setting("DATA_KEY")) throw new Error("The file data-key is missing.");
    try { openVault(folder).unseal(sealed.payload); } catch { throw new Error("The file data-key does not open the database."); }
  } finally { db.close(); }
}

/**
 * Copies the data folder from before the rename to its new place, once. The old folder is only read, so the old app
 * can be used again. The copy is made next to the new place and put there only when it has been checked.
 * Returns "moved", "already" (the new folder is in use), or "none" (there is nothing to move).
 * Throws when there is data that cannot be copied: the server must then not start with an empty folder.
 */
export function moveData(from, to, { copy = copyFileSync } = {}) {
  const there = namesIn(to);
  if (there?.some(isDatabase)) return "already";
  if (!namesIn(from)?.some(isServerFile)) return "none";
  if (there?.some(isServerFile)) throw new Error(`${to} holds settings or keys, but no database. The two folders are not mixed. Move that folder away.`);
  if (isOpen(from)) throw new Error("Soulbeat Server is still running. Quit it from its icon in the menu bar, then open Hugsper Server again.");

  const prefix = `${basename(to)}.moving-`;
  mkdirSync(dirname(to), { recursive: true });
  for (const name of readdirSync(dirname(to))) if (name.startsWith(prefix) && !isAlive(Number(name.slice(prefix.length)))) rmSync(join(dirname(to), name), { recursive: true, force: true });
  const staging = `${to}.moving-${process.pid}`;
  try {
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { mode: 0o700 });
    const files = filesIn(from);
    for (const { path, folder, mode } of files) {
      if (folder) mkdirSync(join(staging, path), { recursive: true });
      else {
        mkdirSync(dirname(join(staging, path)), { recursive: true });
        // On macOS this shares the space on the disk until one of the two changes.
        copy(join(from, path), join(staging, path), constants.COPYFILE_FICLONE);
      }
      chmodSync(join(staging, path), mode);
    }
    for (const { path, folder } of files) {
      if (!folder && fingerprint(join(from, path)) !== fingerprint(join(staging, path))) throw new Error(`The copy of ${path} is not the same as the file.`);
    }
    if (JSON.stringify(filesIn(from)) !== JSON.stringify(files)) throw new Error("The old folder changed while it was copied. Is another server still using it?");
    checkDatabase(staging);
    writeFileSync(join(staging, "moved-from.json"), JSON.stringify({ from, at: new Date().toISOString(), files: files.filter((file) => !file.folder).length }), { mode: 0o600 });
    // What is there has no server data, such as the window's own files. It is kept aside all the same.
    if (there?.length) renameSync(to, `${to}.before-move-${Date.now()}`);
    else if (there) rmSync(to, { recursive: true });
    renameSync(staging, to);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    // Two starts at once: the other one was quicker.
    if (namesIn(to)?.some(isDatabase)) return "already";
    throw new Error(`The data could not be copied to ${to}. Nothing in ${from} was changed. ${error.message}`, { cause: error });
  }
  return "moved";
}
