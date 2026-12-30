import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { forgetLines } from "./drawings.js";

const DAY = 24 * 60 * 60 * 1000;
/** Where the files of each kind are, and their names. */
const FILES = {
  voice_clips: ["voice", (id) => [`${id}.m4a`]], media: ["media", (id) => [id, `${id}.voice`, `${id}.poster`]],
  stickers: ["stickers", (id) => [id, `${id}.sound`]], tunes: ["tunes", (id) => [id]], sounds: ["sounds", (id) => [id]],
  // From an earlier version. See `recordings.js`.
  sos: ["sos", (id) => [id]],
};

/** Deletes the files of all rows of `table` where `column` is `value`. The rows themselves go with the account or the room. */
export function forgetFiles(db, dataDir, table, column, value) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) return;
  const [folder, names] = FILES[table];
  for (const { id } of db.prepare(`SELECT id FROM ${table} WHERE ${column} = ?`).all(value)) {
    for (const name of names(id)) rmSync(join(dataDir, folder, name), { recursive: true, force: true });
  }
}

/**
 * Deletes rooms that nobody is in. Only someone inside can invite, so nobody could ever come back to one.
 */
export function forgetEmptyRooms(db, dataDir) {
  for (const { id } of db.prepare("SELECT id FROM rooms WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE room_id = rooms.id)").all()) {
    for (const table of ["voice_clips", "media", "stickers", "tunes"]) forgetFiles(db, dataDir, table, "room_id", id);
    db.prepare("DELETE FROM rooms WHERE id = ?").run(id);
  }
}

/** Deletes what is in the event log from people who have no account any more, and what was meant only for them. */
export function forgetEventsOfGone(db) {
  for (const { id } of db.prepare("SELECT DISTINCT actor_id AS id FROM events WHERE actor_id NOT IN (SELECT id FROM users)").all()) {
    forgetLines(db, id);
    db.prepare("DELETE FROM events WHERE actor_id = ?").run(id);
  }
  const people = new Set(db.prepare("SELECT id FROM users").all().map((row) => row.id));
  for (const { revision, payload } of db.prepare("SELECT revision, payload FROM events WHERE type LIKE 'care.%' OR type LIKE 'near.%' OR type LIKE 'workout.%' OR type LIKE 'sos.%'").all()) {
    const { to } = JSON.parse(payload);
    if (to && !people.has(to)) db.prepare("DELETE FROM events WHERE revision = ?").run(revision);
  }
}

/** Everything in a room that can show a sticker, as text. */
function wordsWithStickers(db, roomId) {
  return [
    "SELECT payload AS text FROM events WHERE room_id = ? AND type != 'touch'", "SELECT canvas AS text FROM canvas_bases WHERE room_id = ?",
    "SELECT canvas AS text FROM drawings WHERE room_id = ?", "SELECT base AS text FROM stickies WHERE room_id = ?", "SELECT marks AS text FROM media WHERE room_id = ?",
    "SELECT places AS text FROM circles JOIN memberships USING (user_id) WHERE room_id = ?",
  ].flatMap((sql) => db.prepare(sql).all(roomId)).map((row) => row.text).filter((text) => text?.includes("sticker:"));
}

/**
 * Deletes stickers that nobody in the room keeps on their page and that are shown nowhere in it. `only` is one that may just have become
 * free. Without it, all are looked at, except new ones: their message may still be on its way.
 */
export function forgetLooseStickers(db, dataDir, now, only = null) {
  const free = "SELECT id, room_id FROM stickers WHERE NOT EXISTS (SELECT 1 FROM sticker_pages JOIN memberships USING (user_id) WHERE sticker_id = stickers.id AND memberships.room_id = stickers.room_id)";
  const loose = only ? db.prepare(`${free} AND id = ?`).all(only) : db.prepare(`${free} AND created_at < ?`).all(now - DAY);
  const rooms = new Map();
  for (const { id, room_id: roomId } of loose) {
    if (!rooms.has(roomId)) rooms.set(roomId, wordsWithStickers(db, roomId));
    if (rooms.get(roomId).some((text) => text.includes(id))) continue;
    forgetFiles(db, dataDir, "stickers", "id", id);
    db.prepare("DELETE FROM stickers WHERE id = ?").run(id);
  }
}

/** Deletes files whose row is gone, for example from an upload that never finished. */
export function forgetLostFiles(db, dataDir, now) {
  // Files older than every account are left alone: then the real database is missing, and this is a new one in its place.
  const oldest = db.prepare("SELECT min(created_at) AS at FROM users").get().at;
  if (oldest == null) return;
  for (const [table, [folder]] of Object.entries(FILES)) {
    if (table === "sos") continue; // Only whoever runs the server decides about these.
    let names;
    try { names = readdirSync(join(dataDir, folder)); } catch { continue; }
    const known = new Set(db.prepare(`SELECT id FROM ${table}`).all().map((row) => row.id));
    for (const name of names) {
      const id = name.match(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=\.|$)/)?.[0];
      if (!id || known.has(id)) continue;
      const at = statSync(join(dataDir, folder, name)).mtimeMs;
      if (at > oldest && now - at > DAY) rmSync(join(dataDir, folder, name), { recursive: true, force: true });
    }
  }
}
