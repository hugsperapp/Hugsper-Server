import { readJson, send, sendError } from "./http.js";

const TYPES = ["reaction", "attention", "haptic", "tap", "message", "voice", "note.created", "media.added"];
const WEEK = 7 * 24 * 60 * 60 * 1000;

/** Tells a sender that what they sent has arrived on a device, and that it was seen. */
export function createReceipts({ db, now, requireMember, blockedEitherWay, publishTo }) {
  const marks = TYPES.map(() => "?").join(", ");

  return async function handle({ req, res, method, path, user }) {
    const match = path.match(/^\/v1\/rooms\/([^/]+)\/receipts$/);
    if (!match) return false;
    const roomId = match[1];
    if (!requireMember(res, roomId, user.id)) return true;

    if (method === "GET") {
      const rows = db.prepare(`
        SELECT receipts.revision, receipts.user_id, receipts.arrived_at, receipts.seen_at FROM receipts
        JOIN events ON events.revision = receipts.revision
        WHERE events.room_id = ? AND events.actor_id = ? ORDER BY receipts.revision DESC LIMIT 60
      `).all(roomId, user.id);
      send(res, 200, { receipts: rows.map((row) => ({ revision: row.revision, userId: row.user_id, state: row.seen_at ? "seen" : "arrived" })) });
      return true;
    }
    if (method !== "POST") return false;

    const body = await readJson(req);
    const upTo = Number(body.upTo);
    const state = body.state === "seen" ? "seen" : body.state === "arrived" ? "arrived" : null;
    if (!state || !Number.isFinite(upTo)) {
      sendError(res, 400, "invalid_receipt", "Say what was seen.");
      return true;
    }
    // Someone who appears offline does not give themselves away.
    if (user.availability === "hidden") {
      send(res, 200, { ok: true });
      return true;
    }
    const column = state === "seen" ? "seen_at" : "arrived_at";
    const events = db.prepare(`
      SELECT events.revision, events.actor_id FROM events
      LEFT JOIN receipts ON receipts.revision = events.revision AND receipts.user_id = ?
      WHERE events.room_id = ? AND events.revision <= ? AND events.actor_id != ? AND events.created_at > ?
        AND events.type IN (${marks}) AND receipts.${column} IS NULL
      ORDER BY events.revision DESC LIMIT 100
    `).all(user.id, roomId, upTo, user.id, now() - WEEK, ...TYPES).filter((event) => !blockedEitherWay(user.id, event.actor_id));
    const save = db.prepare(`
      INSERT INTO receipts (revision, user_id, arrived_at, seen_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (revision, user_id) DO UPDATE SET seen_at = coalesce(receipts.seen_at, excluded.seen_at)
    `);
    for (const event of events) save.run(event.revision, user.id, now(), state === "seen" ? now() : null);
    for (const sender of new Set(events.map((event) => event.actor_id))) publishTo(roomId, user.id, sender, "receipt");
    send(res, 200, { ok: true });
    return true;
  };
}
