import { forgetCareEvents } from "./care.js";
import { forgetWorkouts } from "./workouts.js";

/**
 * Rooms are kept apart: what two people share belongs to their room, and ends with it.
 *
 * Some things are kept per pair of people, not per room, such as who may see whose heart rate. They are only valid
 * while both are in a room together. `room_people` remembers everyone who was ever in a room, because an old room
 * holds what they shared, and a new person must not find it.
 */

/** Who may see what of whom. Blocks are not in here: they stay after two people have parted. */
const PAIRS = [
  ["health_consents", "owner_id", "partner_id"], ["health_summaries", "owner_id", "partner_id"], ["live_heart", "owner_id", "partner_id"],
  ["care_rules", "user_id", "subject_id"], ["care_alerts", "user_id", "subject_id"],
  ["place_shares", "owner_id", "partner_id"], ["nearness", "a_id", "b_id"], ["voice_mutes", "user_id", "muted_id"],
  ["workout_mutes", "user_id", "muted_id"], ["workout_notices", "owner_id", "partner_id"],
];

const together = (a, b) => `EXISTS (SELECT 1 FROM memberships x JOIN memberships y ON y.room_id = x.room_id WHERE x.user_id = ${a} AND y.user_id = ${b})`;

/** Deletes what people shared with someone who is in no room with them any more. */
export function forgetStrangers(db) {
  for (const [table, a, b] of PAIRS) db.prepare(`DELETE FROM ${table} WHERE ${a} <> ${b} AND NOT ${together(`${table}.${a}`, `${table}.${b}`)}`).run();
  db.prepare(`UPDATE palettes SET offer = NULL, offer_by = NULL, offer_at = NULL WHERE offer_by IS NOT NULL AND NOT ${together("palettes.user_id", "palettes.offer_by")}`).run();
  db.prepare("DELETE FROM places WHERE NOT EXISTS (SELECT 1 FROM place_shares WHERE owner_id = places.user_id)").run();
  // An invitation counts only while the one who wrote it is there.
  db.prepare("DELETE FROM invites WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE room_id = invites.room_id AND user_id = invites.created_by)").run();
  forgetCareEvents(db);
  forgetWorkouts(db);
}

/** A room that both are in, or null. With `roomId`, only that one counts. */
export function sharedRoom(db, a, b, roomId = null) {
  if (!a || !b || a === b) return null;
  return db.prepare(`
    SELECT x.room_id FROM memberships x JOIN memberships y ON y.room_id = x.room_id
    WHERE x.user_id = ? AND y.user_id = ? AND (? IS NULL OR x.room_id = ?) ORDER BY x.joined_at DESC, x.room_id
  `).get(a, b, roomId, roomId)?.room_id ?? null;
}

/** They are or were in a room together. Nobody can find out anything about other people. */
export function haveMet(db, a, b) {
  return Boolean(db.prepare("SELECT 1 FROM room_people x JOIN room_people y ON y.room_id = x.room_id WHERE x.user_id = ? AND y.user_id = ?").get(a, b));
}

/** Whether this person may come into the room: there is a place that never belonged to anyone, or it is their own. */
export function hasPlaceFor(db, roomId, userId, cap) {
  const people = db.prepare("SELECT user_id FROM room_people WHERE room_id = ?").all(roomId).map((row) => row.user_id);
  return people.includes(userId) || people.length < cap;
}

/** Everyone who comes into a room is written down by the database itself, so no way in can forget it. */
export function prepareRooms(db) {
  const isNew = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_people'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS room_people (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      PRIMARY KEY (room_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_room_people_user ON room_people(user_id);
    CREATE TRIGGER IF NOT EXISTS remember_people AFTER INSERT ON memberships BEGIN
      INSERT OR IGNORE INTO room_people (room_id, user_id) VALUES (NEW.room_id, NEW.user_id);
    END;
    CREATE TABLE IF NOT EXISTS sound_rooms (
      sound_id TEXT NOT NULL REFERENCES sounds(id) ON DELETE CASCADE,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      PRIMARY KEY (sound_id, room_id)
    );
  `);
  if (isNew) {
    db.exec(`
      INSERT OR IGNORE INTO room_people (room_id, user_id) SELECT room_id, user_id FROM memberships;
      INSERT OR IGNORE INTO room_people (room_id, user_id) SELECT DISTINCT room_id, actor_id FROM events;
    `);
  }
  return isNew;
}

/** Once, for messages from before `sound_rooms`: where each spoken word was sent. */
export function rememberSounds(db) {
  const add = db.prepare("INSERT OR IGNORE INTO sound_rooms (sound_id, room_id) SELECT id, ? FROM sounds WHERE id = ?");
  for (const { room_id: roomId, payload } of db.prepare("SELECT room_id, payload FROM events WHERE type = 'message'").all()) {
    const { voice } = JSON.parse(payload);
    if (voice) add.run(roomId, String(voice));
  }
}
