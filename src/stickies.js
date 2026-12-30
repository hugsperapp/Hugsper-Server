import { canvasesOf, isEmpty, removeLines } from "./drawings.js";
import { readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";

/** For one room. Every note is read whole, so there is an end to them. */
const MOST = 500;
const RATE = { windowMs: 60_000, max: 30 };
/** These put something on a note. The others only change what is there. */
const ADDS = new Set(["stroke.begin", "stamp"]);

function insert(db, { roomId, main, paper = "", by, at }) {
  const noteId = id();
  db.prepare("INSERT INTO stickies (id, room_id, main, paper, created_by, created_at, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(noteId, roomId, main ? 1 : 0, paper && db.seal(paper), by, at, at);
  return db.prepare("SELECT * FROM stickies WHERE id = ?").get(noteId);
}

/**
 * Sticky notes. A room has many, and each is a canvas of its own: the events with its id in the column `note`, on top of `base`.
 * The one with `main` is the canvas that old apps know. Its lines have no `note`, and its base is in `canvas_bases`.
 */
export function createStickies({ db, now, requireMember, canSendToRoom, blockedEitherWay, appendEvent, allow, roomMembers }) {
  const find = (noteId) => db.prepare("SELECT * FROM stickies WHERE id = ?").get(noteId);
  const mainOf = (roomId) => db.prepare("SELECT * FROM stickies WHERE room_id = ? AND main = 1").get(roomId);
  const seenBy = (viewerId) => (authorId) => authorId === viewerId || !blockedEitherWay(viewerId, authorId);
  /** The old canvas is in both people's hands, whoever drew first. */
  const visible = (note, viewerId) => Boolean(note.main) || !note.created_by || seenBy(viewerId)(note.created_by);

  /** The note of the old canvas, made when there is something on it and none yet. */
  function ensureMain(roomId) {
    const known = mainOf(roomId);
    if (known) return known;
    const canvas = canvasesOf(db, roomId, [{ id: "", main: 1 }]).get("");
    if (isEmpty(canvas)) return null;
    const first = db.prepare("SELECT actor_id, created_at FROM events WHERE room_id = ? AND note IS NULL AND type IN ('stroke.begin', 'stamp') ORDER BY revision LIMIT 1").get(roomId);
    const author = first?.actor_id ?? [...canvas.strokes, ...canvas.stamps][0].authorId;
    const by = db.prepare("SELECT 1 FROM users WHERE id = ?").get(author) ? author : null;
    return insert(db, { roomId, main: true, by, at: first?.created_at ?? now() });
  }

  /** These notes of one room, as this person sees them. */
  function show(roomId, viewerId, notes) {
    const contents = canvasesOf(db, roomId, notes, seenBy(viewerId));
    return notes.map((note) => ({
      id: note.id, roomId: note.room_id, paper: note.paper, createdBy: note.created_by, createdAt: note.created_at, changedAt: note.changed_at,
      canvas: Boolean(note.main), content: contents.get(note.id),
    }));
  }

  function drop(note, userId) {
    db.prepare("DELETE FROM stickies WHERE id = ?").run(note.id);
    appendEvent(note.room_id, userId, "sticky.removed", { noteId: note.id });
  }

  function remove(note, userId) {
    removeLines(db, note);
    drop(note, userId);
  }

  /** The old canvas went into the archive, or another drawing takes its place. */
  function dropMain(roomId, userId) {
    const note = mainOf(roomId);
    if (note) drop(note, userId);
  }

  function addMain(roomId, userId) {
    const note = ensureMain(roomId);
    if (note) appendEvent(roomId, userId, "sticky.added", { noteId: note.id });
  }

  const has = (roomId, userId, noteId) => {
    const note = find(noteId);
    return Boolean(note) && note.room_id === roomId && visible(note, userId);
  };

  /** One drawing event. Without `noteId` it belongs to the old canvas. Null when that note is gone. */
  function line(roomId, userId, type, payload, noteId) {
    let note;
    if (noteId) {
      if (!has(roomId, userId, noteId)) return null;
      note = find(noteId);
    } else {
      note = ensureMain(roomId);
      if (!note && ADDS.has(type)) {
        // Whatever is still here belonged to a note that is gone.
        removeLines(db, { room_id: roomId, main: 1 });
        note = insert(db, { roomId, main: true, by: userId, at: now() });
        appendEvent(roomId, userId, "sticky.added", { noteId: note.id });
      }
    }
    if (note) {
      const closed = JSON.parse(note.closed_by).filter((one) => one !== userId);
      db.prepare("UPDATE stickies SET changed_at = ?, closed_by = ? WHERE id = ?").run(now(), JSON.stringify(closed), note.id);
    }
    return appendEvent(roomId, userId, type, note ? { ...payload, noteId: note.id } : payload, note && !note.main ? note.id : null);
  }

  async function handle({ req, res, method, path, user }) {
    const refuse = () => { sendError(res, 403, "blocked", "This room is blocked."); return true; };
    const list = path.match(/^\/v1\/rooms\/([^/]+)\/stickies$/);
    if (list) {
      const roomId = list[1];
      if (!requireMember(res, roomId, user.id)) return true;
      if (method === "GET") {
        ensureMain(roomId);
        const notes = db.prepare("SELECT * FROM stickies WHERE room_id = ? ORDER BY created_at DESC, id DESC").all(roomId).filter((note) => visible(note, user.id));
        send(res, 200, { notes: show(roomId, user.id, notes) });
        return true;
      }
      if (method !== "POST") return false;
      if (!canSendToRoom(roomId, user.id)) return refuse();
      const paper = String((await readJson(req)).paper ?? "");
      if (!/^[A-Za-z]{1,20}$/.test(paper)) {
        sendError(res, 400, "invalid_sticky", "Choose a paper.");
        return true;
      }
      if (!allow(`sticky:${user.id}`, RATE)) {
        sendError(res, 429, "rate_limited", "Slow down a little.");
        return true;
      }
      if (db.prepare("SELECT count(*) AS count FROM stickies WHERE room_id = ?").get(roomId).count >= MOST) {
        sendError(res, 409, "too_many_stickies", "There are too many sticky notes. Delete some first.");
        return true;
      }
      const note = insert(db, { roomId, paper, by: user.id, at: now() });
      appendEvent(roomId, user.id, "sticky.added", { noteId: note.id });
      send(res, 201, { note: show(roomId, user.id, [note])[0] });
      return true;
    }

    const match = path.match(/^\/v1\/stickies\/([^/]+)(?:\/(open|close))?$/);
    if (!match) return false;
    const [, noteId, action] = match;
    if (!(action ? method === "POST" : ["GET", "DELETE"].includes(method))) return false;
    const note = find(noteId);
    if (note && !requireMember(res, note.room_id, user.id)) return true;
    if (!note || !visible(note, user.id)) {
      sendError(res, 404, "not_found", "This note was deleted.");
      return true;
    }
    if (method === "GET") {
      send(res, 200, { note: show(note.room_id, user.id, [note])[0] });
      return true;
    }
    if (!canSendToRoom(note.room_id, user.id)) return refuse();
    if (method === "DELETE") {
      // Deleting means gone, also the drawing from the archive that was open on it.
      if (note.main) db.prepare("DELETE FROM drawings WHERE id = (SELECT drawing_id FROM canvas_bases WHERE room_id = ?)").run(note.room_id);
      remove(note, user.id);
      send(res, 200, { ok: true });
      return true;
    }
    const closed = new Set(JSON.parse(note.closed_by));
    if (action === "open") closed.delete(user.id);
    else closed.add(user.id);
    const gone = action === "close" && roomMembers(note.room_id).every((member) => closed.has(member.id))
      && isEmpty(canvasesOf(db, note.room_id, [note]).get(note.id));
    if (gone) remove(note, user.id);
    else db.prepare("UPDATE stickies SET closed_by = ? WHERE id = ?").run(JSON.stringify([...closed]), note.id);
    send(res, 200, action === "close" ? { ok: true, removed: gone } : { ok: true });
    return true;
  }

  return { handle, has, line, ensureMain, addMain, dropMain, show };
}
