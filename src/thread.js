import { shownClip } from "./features.js";
import { send, sendError } from "./http.js";
import { shownMedia } from "./media.js";

/** Not from someone who is blocked either way. `author` is a column, `:viewer` the reader. */
export const unblocked = (author) => `NOT EXISTS (SELECT 1 FROM blocks WHERE (blocker_id = :viewer AND blocked_id = ${author}) OR (blocker_id = ${author} AND blocked_id = :viewer))`;

/** Each kind: its rows with the column `key`, which tells apart two things of the same millisecond. */
const SOURCES = {
  media: `SELECT *, id AS key FROM media WHERE room_id = :room AND ${unblocked("author_id")}`,
  voice: `SELECT voice_clips.*, voice_clips.id AS key, users.display_name FROM voice_clips JOIN users ON users.id = author_id WHERE room_id = :room AND ${unblocked("author_id")}`,
  sticky: `SELECT *, id AS key FROM stickies WHERE room_id = :room AND (main = 1 OR created_by IS NULL OR ${unblocked("created_by")})`,
  message: `SELECT *, CAST(revision AS TEXT) AS key FROM events WHERE room_id = :room AND type = 'message' AND ${unblocked("actor_id")}`,
};

/** Everything a couple sent each other, in the order of time and in pages. */
export function createThread({ db, requireMember, stickies }) {
  return async function handle({ res, method, path, url, user }) {
    const match = path.match(/^\/v1\/rooms\/([^/]+)\/thread$/);
    if (!match || method !== "GET") return false;
    const roomId = match[1];
    if (!requireMember(res, roomId, user.id)) return true;
    const limit = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get("limit")) || 40)));
    const before = url.searchParams.get("before");
    const cursor = before === null ? [null, Number.MAX_SAFE_INTEGER, ""] : before.match(/^(\d{1,15}):([0-9A-Za-z-]{1,64})$/);
    if (!cursor) {
      sendError(res, 400, "invalid_cursor", "Load the conversation from the start.");
      return true;
    }
    const values = { room: roomId, viewer: user.id, at: Number(cursor[1]), key: cursor[2], most: limit + 1 };
    stickies.ensureMain(roomId);
    const rows = Object.entries(SOURCES).flatMap(([kind, sql]) => db
      .prepare(`SELECT * FROM (${sql}) WHERE created_at < :at OR (created_at = :at AND key < :key) ORDER BY created_at DESC, key DESC LIMIT :most`)
      .all(values).map((row) => ({ kind, row })));
    // The same order as in SQL, which compares the bytes.
    rows.sort((a, b) => b.row.created_at - a.row.created_at || (a.row.key < b.row.key ? 1 : -1));
    const page = rows.slice(0, limit);
    const notes = new Map(stickies.show(roomId, user.id, page.filter((item) => item.kind === "sticky").map((item) => item.row)).map((note) => [note.id, note]));
    const items = page.map(({ kind, row }) => ({
      kind, createdAt: row.created_at,
      ...(kind === "media" ? { media: shownMedia(row) }
        : kind === "voice" ? { voice: shownClip(row) }
        : kind === "sticky" ? { note: notes.get(row.id) }
        : { event: { revision: row.revision, roomId: row.room_id, actorId: row.actor_id, type: row.type, payload: JSON.parse(row.payload), createdAt: row.created_at } }),
    }));
    const last = page.at(-1)?.row;
    send(res, 200, { items, next: rows.length > limit ? `${last.created_at}:${last.key}` : null });
    return true;
  };
}
