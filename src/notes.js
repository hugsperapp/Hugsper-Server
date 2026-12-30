import { readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";

const MAX_NOTES = 300;
const MAX_ITEMS = 200;

/**
 * Notes that everyone in a room can read, change, and tick off. A note has a title, free text, and a list.
 * Events say only that something changed, never what, so deleted text is really gone.
 */
export function createNotes({ db, now, requireMember, canSendToRoom, blockedEitherWay, appendEvent }) {
  const items = (noteId) => db.prepare("SELECT * FROM note_items WHERE note_id = ? ORDER BY position, created_at").all(noteId);
  const find = (noteId) => db.prepare("SELECT * FROM notes WHERE id = ?").get(noteId);

  const shown = (row) => ({
    id: row.id,
    title: row.title,
    body: row.body,
    items: items(row.id).map((item) => ({ id: item.id, text: item.text, done: item.done_at != null, doneBy: item.done_by })),
    createdBy: row.created_by,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  });

  /** Several lines become several entries, so a whole list can be pasted. */
  const lines = (value) => (Array.isArray(value) ? value : []).flatMap((text) => String(text).split("\n"))
    .map((text) => text.trim().slice(0, 200)).filter(Boolean);

  function addItems(noteId, texts) {
    const { count, last } = db.prepare("SELECT count(*) AS count, max(position) AS last FROM note_items WHERE note_id = ?").get(noteId);
    const insert = db.prepare("INSERT INTO note_items (id, note_id, text, position, created_at) VALUES (?, ?, ?, ?, ?)");
    texts.slice(0, MAX_ITEMS - count).forEach((text, index) => insert.run(id(), noteId, db.seal(text), (last ?? 0) + index + 1, now()));
  }

  return async function handle({ req, res, method, path, user }) {
    const list = path.match(/^\/v1\/rooms\/([^/]+)\/notes$/);
    if (list) {
      const roomId = list[1];
      if (!requireMember(res, roomId, user.id)) return true;
      if (method === "GET") {
        const notes = db.prepare("SELECT * FROM notes WHERE room_id = ? ORDER BY updated_at DESC").all(roomId)
          .filter((note) => !note.created_by || !blockedEitherWay(user.id, note.created_by));
        send(res, 200, { notes: notes.map(shown) });
        return true;
      }
      if (method === "POST") {
        if (!canSendToRoom(roomId, user.id)) return refuse(res);
        const body = await readJson(req);
        const title = String(body.title || "").trim().slice(0, 80);
        if (!title) {
          sendError(res, 400, "invalid_note", "Give the note a name.");
          return true;
        }
        if (db.prepare("SELECT count(*) AS count FROM notes WHERE room_id = ?").get(roomId).count >= MAX_NOTES) {
          sendError(res, 409, "too_many_notes", "There are too many notes. Delete some old ones first.");
          return true;
        }
        const noteId = id();
        db.prepare("INSERT INTO notes (id, room_id, title, body, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(noteId, roomId, db.seal(title), db.seal(String(body.body || "").slice(0, 10_000)), user.id, now(), now());
        addItems(noteId, lines(body.items));
        appendEvent(roomId, user.id, "note.created", { noteId });
        send(res, 201, { note: shown(find(noteId)) });
        return true;
      }
      return false;
    }

    const match = path.match(/^\/v1\/notes\/([^/]+)(?:\/items(?:\/([^/]+))?)?$/);
    if (!match) return false;
    const note = find(match[1]);
    if (!note) {
      sendError(res, 404, "not_found", "This note was deleted.");
      return true;
    }
    if (!requireMember(res, note.room_id, user.id)) return true;
    if (!canSendToRoom(note.room_id, user.id)) return refuse(res);
    const onItems = path.includes("/items");
    const body = method === "DELETE" ? {} : await readJson(req);

    if (!onItems && method === "DELETE") {
      db.prepare("DELETE FROM notes WHERE id = ?").run(note.id);
      appendEvent(note.room_id, user.id, "note.changed", { noteId: note.id });
      send(res, 200, { ok: true });
      return true;
    }
    if (!onItems && method === "PATCH") {
      // `was` is the text this person started from. If it changed meanwhile, neither text may be lost.
      if (body.body != null && body.was != null && body.was !== note.body && body.body !== note.body) {
        send(res, 409, { error: { code: "note_changed", message: "The text changed at the same time." }, note: shown(note) });
        return true;
      }
      const title = body.title == null ? note.title : String(body.title).trim().slice(0, 80) || note.title;
      const text = body.body == null ? note.body : String(body.body).slice(0, 10_000);
      const archivedAt = body.archived == null ? note.archived_at : body.archived ? note.archived_at || now() : null;
      db.prepare("UPDATE notes SET title = ?, body = ?, archived_at = ? WHERE id = ?").run(db.seal(title), db.seal(text), archivedAt, note.id);
      // To use a shopping list again next week.
      if (body.as === "list" && text.trim()) {
        const all = lines([text]);
        if (items(note.id).length + all.length > MAX_ITEMS) {
          sendError(res, 409, "too_many_items", `A list can have up to ${MAX_ITEMS} entries.`);
          return true;
        }
        const old = new Set(items(note.id).map((item) => item.id));
        addItems(note.id, all.map((line) => line.replace(/^[-*•✓]\s+/, "") || line));
        const ticked = items(note.id).filter((item) => !old.has(item.id)).filter((_, index) => all[index].startsWith("✓ "));
        for (const item of ticked) db.prepare("UPDATE note_items SET done_at = ?, done_by = ? WHERE id = ?").run(now(), user.id, item.id);
        db.prepare("UPDATE notes SET body = ? WHERE id = ?").run(db.seal(""), note.id);
      } else if (body.as === "text") {
        // What is ticked off keeps its mark, so that nothing gets lost on the way.
        const all = [text.trim(), ...items(note.id).map((item) => `${item.done_at == null ? "-" : "✓"} ${item.text}`)].filter(Boolean).join("\n");
        if (all.length > 10_000) {
          sendError(res, 409, "too_long", "The list is too long for one text.");
          return true;
        }
        db.prepare("UPDATE notes SET body = ? WHERE id = ?").run(db.seal(all), note.id);
        db.prepare("DELETE FROM note_items WHERE note_id = ?").run(note.id);
      }
      if (body.untick) db.prepare("UPDATE note_items SET done_at = NULL, done_by = NULL WHERE note_id = ?").run(note.id);
    } else if (onItems && !match[2] && method === "POST") {
      const texts = lines(body.items);
      if (!texts.length) {
        sendError(res, 400, "invalid_item", "Write something first.");
        return true;
      }
      if (items(note.id).length + texts.length > MAX_ITEMS) {
        sendError(res, 409, "too_many_items", `A list can have up to ${MAX_ITEMS} entries.`);
        return true;
      }
      addItems(note.id, texts);
    } else if (match[2] && ["PATCH", "DELETE"].includes(method)) {
      const item = db.prepare("SELECT * FROM note_items WHERE id = ? AND note_id = ?").get(match[2], note.id);
      if (!item) {
        sendError(res, 404, "not_found", "This entry was deleted.");
        return true;
      }
      if (method === "DELETE") {
        db.prepare("DELETE FROM note_items WHERE id = ?").run(item.id);
      } else {
        const done = body.done == null ? item.done_at != null : Boolean(body.done);
        db.prepare("UPDATE note_items SET text = ?, done_at = ?, done_by = ? WHERE id = ?").run(
          db.seal(body.text == null ? item.text : String(body.text).trim().slice(0, 200) || item.text),
          done ? item.done_at ?? now() : null, done ? item.done_by ?? user.id : null, item.id,
        );
      }
    } else {
      return false;
    }
    db.prepare("UPDATE notes SET updated_at = ? WHERE id = ?").run(now(), note.id);
    appendEvent(note.room_id, user.id, "note.changed", { noteId: note.id });
    send(res, 200, { note: shown(find(note.id)) });
    return true;
  };
}

function refuse(res) {
  sendError(res, 403, "blocked", "This room is blocked.");
  return true;
}
