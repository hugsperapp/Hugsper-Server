import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setting } from "./names.js";

const TEXT = "sb1:";
const FILE = Buffer.from("SBV1");

/**
 * Encrypts what people share before it is written to the disk (AES-256-GCM).
 *
 * The key is HUGSPER_DATA_KEY, or the file `data-key` in the data folder. Without it nothing can be read again,
 * so a backup needs it. It protects a copied database, a stolen backup without the key, and discarded disks.
 * It does not hide anything from the person who runs the server.
 */
export function openVault(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const key = loadKey(dataDir);

  function lock(data, about) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    if (about) cipher.setAAD(Buffer.from(about));
    const body = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }

  function unlock(data, about) {
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    if (about) cipher.setAAD(Buffer.from(about));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
  }

  const seal = (text) => (text == null ? text : TEXT + lock(Buffer.from(String(text), "utf8")).toString("base64"));
  /** Text from before encryption is returned as it is. */
  const unseal = (text) => (typeof text === "string" && text.startsWith(TEXT) ? unlock(Buffer.from(text.slice(TEXT.length), "base64")).toString("utf8") : text);
  const isSealed = (text) => typeof text === "string" && text.startsWith(TEXT);

  // A file is a row of parts, so that a recording can grow while it is encrypted.
  function part(data, path, index) {
    const body = lock(data, `${basename(path)}:${index}`);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    return Buffer.concat([size, body]);
  }

  function writeFile(path, data) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.concat([FILE, part(data, path, 0)]), { mode: 0o600, flush: true });
  }

  /** `index` counts from 0. The first one starts the file. */
  function appendFile(path, data, index) {
    if (index === 0) return writeFile(path, data);
    appendFileSync(path, part(data, path, index), { flush: true });
  }

  /** One part after the other, so that a long film never has to fit into memory. */
  function* readParts(path) {
    const file = openSync(path, "r");
    try {
      const take = (count, at) => {
        const data = Buffer.alloc(count);
        return readSync(file, data, 0, count, at) === count ? data : null;
      };
      if (!take(4, 0)?.equals(FILE)) return void (yield readFileSync(path));
      const end = fstatSync(file).size;
      for (let at = 4, index = 0; at + 4 <= end; index += 1) {
        const size = take(4, at).readUInt32BE(0);
        if (at + 4 + size > end) return; // The last part was cut off by a crash.
        yield unlock(take(size, at + 4), `${basename(path)}:${index}`);
        at += 4 + size;
      }
    } finally { closeSync(file); }
  }

  function readFile(path) {
    const parts = [...readParts(path)];
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }

  /** Files from before encryption. */
  function sealFiles(folder) {
    if (!existsSync(folder)) return;
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (!statSync(path).isFile()) continue;
      const raw = readFileSync(path);
      if (raw.subarray(0, 4).equals(FILE)) continue;
      // Written next to it first, so a crash never leaves half a file.
      writeFileSync(`${path}.sealing`, Buffer.concat([FILE, part(raw, path, 0)]), { mode: 0o600, flush: true });
      renameSync(`${path}.sealing`, path);
    }
  }

  return { seal, unseal, isSealed, writeFile, appendFile, readFile, readParts, sealFiles };
}

function loadKey(dataDir) {
  const given = setting("DATA_KEY");
  if (given) return scryptSync(given, "soulbeat-data", 32);
  const path = join(dataDir, "data-key");
  try {
    const saved = Buffer.from(readFileSync(path, "utf8").trim(), "base64url");
    if (saved.length === 32) return saved;
    throw new Error(`${path} is damaged. Restore it from a backup.`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const key = randomBytes(32);
  writeFileSync(path, `${key.toString("base64url")}\n`, { mode: 0o600, flag: "wx", flush: true });
  return key;
}

/** Columns that hold what people wrote or measured. */
const PRIVATE = [
  ["events", "payload"], ["media", "text"], ["media", "marks"], ["notes", "title"], ["notes", "body"], ["note_items", "text"], ["drawings", "title"],
  ["drawings", "canvas"], ["canvas_bases", "canvas"], ["stickies", "paper"], ["stickies", "base"], ["health_summaries", "payload"], ["reminders", "title"], ["reports", "reason"], ["circles", "places"], ["body_log", "value"], ["places", "latitude"], ["places", "longitude"],
];

/** Runs once for data from before encryption, and does nothing afterwards. */
export function sealDatabase(db, vault) {
  let changed = 0;
  db.exec("BEGIN");
  try {
    for (const [table, column] of PRIVATE) {
      const rows = db.prepare(`SELECT rowid AS id, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL AND ${column} <> '' AND substr(${column}, 1, 4) <> '${TEXT}'`).all();
      const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
      for (const row of rows) {
        update.run(vault.seal(row.value), row.id);
        changed += 1;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  // The old text would otherwise stay in unused parts of the file.
  if (changed) db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
  return changed;
}

/** Every query reads private text in the clear, so only the places that write have to think of it. */
export function readThrough(db, vault) {
  const prepare = db.prepare.bind(db);
  const clear = (row) => {
    if (!row) return row;
    for (const [name, value] of Object.entries(row)) {
      if (!vault.isSealed(value)) continue;
      // Someone may have typed the marker themselves. That is not worth an error.
      try { row[name] = vault.unseal(value); } catch { /* stays as it is */ }
    }
    return row;
  };
  db.prepare = (sql) => {
    const statement = prepare(sql);
    return {
      run: (...values) => statement.run(...values),
      get: (...values) => clear(statement.get(...values)),
      all: (...values) => statement.all(...values).map(clear),
    };
  };
  db.seal = vault.seal;
  return db;
}
