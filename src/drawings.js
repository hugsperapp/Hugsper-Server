import { reduceCanvas } from "./canvas.js";
import { readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";

const MAX_DRAWINGS = 300;
const EMPTY = { strokes: [], stamps: [] };
/** Events that make up the canvas. */
const LINES = "(type LIKE 'stroke.%' OR type IN ('stamp', 'stamp.update', 'stamp.erase', 'undo', 'redo', 'clear'))";

const baseOf = (db, roomId) => db.prepare("SELECT * FROM canvas_bases WHERE room_id = ?").get(roomId);

/** What is on each of these sticky notes of one room, by its id. `isSeen` says whose lines count. All lines are read in one go. */
export function canvasesOf(db, roomId, notes, isSeen = () => true) {
  const main = notes.some((note) => note.main);
  const start = main ? baseOf(db, roomId) : null;
  const ids = notes.filter((note) => !note.main).map((note) => note.id);
  const rows = notes.length ? db.prepare(`SELECT * FROM events WHERE room_id = ? AND (note IN (${ids.map(() => "?").join() || "NULL"}) OR (? AND note IS NULL AND revision > ?)) AND ${LINES} ORDER BY revision ASC`)
    .all(roomId, ...ids, main ? 1 : 0, start?.revision ?? 0) : [];
  const lines = Map.groupBy(rows.filter((row) => isSeen(row.actor_id)), (row) => row.note ?? null);
  return new Map(notes.map((note) => {
    const base = note.main ? start?.canvas : note.base;
    const events = (lines.get(note.main ? null : note.id) ?? []).map((row) => ({ actorId: row.actor_id, type: row.type, payload: JSON.parse(row.payload) }));
    return [note.id, reduceCanvas(events, onlyOf(base ? JSON.parse(base) : EMPTY, isSeen))];
  }));
}

/** What is on the canvas that old apps know. */
const canvasOf = (db, roomId, isSeen) => canvasesOf(db, roomId, [{ id: "", main: 1 }], isSeen).get("");

const onlyOf = (canvas, isSeen) => ({ strokes: canvas.strokes.filter((item) => isSeen(item.authorId)), stamps: canvas.stamps.filter((item) => isSeen(item.authorId)) });

function saveBase(db, roomId, revision, canvas, drawingId) {
  db.prepare(`
    INSERT INTO canvas_bases (room_id, revision, canvas, drawing_id) VALUES (?, ?, ?, ?)
    ON CONFLICT (room_id) DO UPDATE SET revision = excluded.revision, canvas = excluded.canvas, drawing_id = excluded.drawing_id
  `).run(roomId, revision, db.seal(JSON.stringify(canvas)), drawingId);
  forgetOldLines(db, roomId);
}

/** Lines from before the base are never drawn again. Without this, a deleted drawing would live on in the event log. */
export function forgetOldLines(db, roomId = null) {
  db.prepare(`DELETE FROM events WHERE (? IS NULL OR room_id = ?) AND note IS NULL AND ${LINES} AND revision <= (SELECT revision FROM canvas_bases WHERE room_id = events.room_id)`).run(roomId, roomId);
}

/** Everything that was drawn on a note that goes. */
export function removeLines(db, note) {
  if (note.main) {
    db.prepare(`DELETE FROM events WHERE room_id = ? AND note IS NULL AND ${LINES}`).run(note.room_id);
    db.prepare("DELETE FROM canvas_bases WHERE room_id = ?").run(note.room_id);
  } else db.prepare("DELETE FROM events WHERE room_id = ? AND note = ?").run(note.room_id, note.id);
}

/** Takes a person's lines out of every canvas, sticky note, and drawing when their account is deleted. */
export function forgetLines(db, userId) {
  const others = (authorId) => authorId !== userId;
  // The canvas becomes a finished drawing first. Otherwise, what the person erased would come back.
  for (const { room_id: roomId, last } of db.prepare(`SELECT room_id, max(revision) AS last FROM events WHERE note IS NULL AND ${LINES} GROUP BY room_id HAVING sum(actor_id = ?) > 0`).all(userId)) {
    saveBase(db, roomId, Math.max(last, baseOf(db, roomId)?.revision ?? 0), canvasOf(db, roomId), baseOf(db, roomId)?.drawing_id ?? null);
  }
  for (const { note: noteId, last } of db.prepare("SELECT note, max(revision) AS last FROM events WHERE note IS NOT NULL GROUP BY note HAVING sum(actor_id = ?) > 0").all(userId)) {
    const note = db.prepare("SELECT * FROM stickies WHERE id = ?").get(noteId);
    if (note) db.prepare("UPDATE stickies SET base = ?, revision = ? WHERE id = ?").run(db.seal(JSON.stringify(canvasesOf(db, note.room_id, [note]).get(noteId))), last, noteId);
    db.prepare("DELETE FROM events WHERE note = ?").run(noteId);
  }
  for (const row of db.prepare("SELECT id, canvas FROM drawings").all().filter((row) => row.canvas.includes(userId))) {
    const canvas = onlyOf(JSON.parse(row.canvas), others);
    if (isEmpty(canvas)) db.prepare("DELETE FROM drawings WHERE id = ?").run(row.id);
    else db.prepare("UPDATE drawings SET canvas = ? WHERE id = ?").run(db.seal(JSON.stringify(canvas)), row.id);
  }
  for (const row of db.prepare("SELECT room_id, canvas FROM canvas_bases").all().filter((row) => row.canvas.includes(userId))) {
    db.prepare("UPDATE canvas_bases SET canvas = ? WHERE room_id = ?").run(db.seal(JSON.stringify(onlyOf(JSON.parse(row.canvas), others))), row.room_id);
  }
  for (const note of db.prepare("SELECT * FROM stickies WHERE base IS NOT NULL").all().filter((note) => note.base.includes(userId))) {
    db.prepare("UPDATE stickies SET base = ? WHERE id = ?").run(db.seal(JSON.stringify(onlyOf(JSON.parse(note.base), others))), note.id);
  }
  // A note that this person made and that is empty now goes with them.
  for (const note of db.prepare("SELECT * FROM stickies WHERE created_by = ?").all(userId)) {
    if (!isEmpty(canvasesOf(db, note.room_id, [note], others).get(note.id))) continue;
    removeLines(db, note);
    db.prepare("DELETE FROM stickies WHERE id = ?").run(note.id);
  }
}

export const isEmpty = (canvas) => !canvas.strokes.length && !canvas.stamps.length;

/**
 * The current canvas and the drawings kept from earlier.
 *
 * The canvas is the events since `canvas_bases.revision`, drawn on top of the drawing stored there.
 * Keeping a drawing starts an empty base, and opening one makes it the base.
 */
export function createDrawings({ db, now, requireMember, canSendToRoom, blockedEitherWay, appendEvent, stickies }) {
  const find = (drawingId) => db.prepare("SELECT * FROM drawings WHERE id = ?").get(drawingId);
  const base = (roomId) => baseOf(db, roomId);

  const seenBy = (viewerId) => (authorId) => !viewerId || authorId === viewerId || !blockedEitherWay(viewerId, authorId);
  const current = (roomId, viewerId) => canvasOf(db, roomId, seenBy(viewerId));

  /** Keeps the canvas. One that was opened from the archive goes back to its own place. */
  function keep(roomId, userId, title) {
    const canvas = current(roomId);
    if (isEmpty(canvas)) return null;
    const opened = base(roomId)?.drawing_id;
    if (opened && find(opened)) {
      db.prepare("UPDATE drawings SET canvas = ?, title = coalesce(?, title), kept_at = ? WHERE id = ?").run(db.seal(JSON.stringify(canvas)), title ? db.seal(title) : null, now(), opened);
      return opened;
    }
    const drawingId = id();
    db.prepare("INSERT INTO drawings (id, room_id, title, kept_by, canvas, kept_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(drawingId, roomId, title ? db.seal(title) : "", userId, db.seal(JSON.stringify(canvas)), now());
    return drawingId;
  }

  function start(roomId, userId, canvas, drawingId) {
    const event = appendEvent(roomId, userId, "canvas.changed", {});
    saveBase(db, roomId, event.revision, canvas, drawingId);
  }

  const shown = (row) => ({ id: row.id, title: row.title, keptAt: row.kept_at, keptBy: row.kept_by });

  async function handle({ req, res, method, path, user }) {
    const list = path.match(/^\/v1\/rooms\/([^/]+)\/drawings$/);
    if (list) {
      const roomId = list[1];
      if (!requireMember(res, roomId, user.id)) return true;
      if (method === "GET") {
        const open = base(roomId)?.drawing_id;
        const rows = db.prepare("SELECT * FROM drawings WHERE room_id = ? ORDER BY kept_at DESC").all(roomId)
          .filter((row) => !row.kept_by || !blockedEitherWay(user.id, row.kept_by));
        // The one on the canvas right now is not in the archive until it is kept again.
        send(res, 200, { drawings: rows.filter((row) => row.id !== open).map(shown) });
        return true;
      }
      if (method === "POST") {
        if (!canSendToRoom(roomId, user.id)) return refuse(res);
        const { title } = await readJson(req);
        if (db.prepare("SELECT count(*) AS count FROM drawings WHERE room_id = ?").get(roomId).count >= MAX_DRAWINGS) {
          sendError(res, 409, "too_many_drawings", "The archive is full. Delete some drawings first.");
          return true;
        }
        const kept = keep(roomId, user.id, String(title || "").trim().slice(0, 60));
        if (!kept) {
          sendError(res, 409, "empty_canvas", "The canvas is empty.");
          return true;
        }
        stickies.dropMain(roomId, user.id);
        start(roomId, user.id, EMPTY, null);
        send(res, 201, { drawing: shown(find(kept)) });
        return true;
      }
      return false;
    }

    const match = path.match(/^\/v1\/drawings\/([^/]+)(\/open)?$/);
    if (!match) return false;
    const drawing = find(match[1]);
    if (!drawing) {
      sendError(res, 404, "not_found", "This drawing was deleted.");
      return true;
    }
    if (!requireMember(res, drawing.room_id, user.id)) return true;
    if (method === "GET" && !match[2]) {
      send(res, 200, { canvas: onlyOf(JSON.parse(drawing.canvas), seenBy(user.id)) });
      return true;
    }
    if (!canSendToRoom(drawing.room_id, user.id)) return refuse(res);
    if (method === "POST" && match[2]) {
      // What is on the canvas now is kept first, so opening never loses a drawing.
      if (base(drawing.room_id)?.drawing_id !== drawing.id) {
        keep(drawing.room_id, user.id, "");
        stickies.dropMain(drawing.room_id, user.id);
        start(drawing.room_id, user.id, JSON.parse(drawing.canvas), drawing.id);
        stickies.addMain(drawing.room_id, user.id);
      }
      send(res, 200, { ok: true });
      return true;
    }
    if (method === "PATCH" && !match[2]) {
      const { title } = await readJson(req);
      db.prepare("UPDATE drawings SET title = ? WHERE id = ?").run(db.seal(String(title || "").trim().slice(0, 60)), drawing.id);
    } else if (method === "DELETE" && !match[2]) {
      db.prepare("DELETE FROM drawings WHERE id = ?").run(drawing.id);
    } else {
      return false;
    }
    appendEvent(drawing.room_id, user.id, "canvas.changed", {});
    send(res, 200, { ok: true });
    return true;
  }

  return { handle, current };
}

function refuse(res) {
  sendError(res, 403, "blocked", "This room is blocked.");
  return true;
}
