import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { readBody, send, sendError } from "./http.js";
import { id } from "./ids.js";

/** How long a plain WAV file plays, from what the file itself says. Null when it is something else. */
export function wavLength(data) {
  if (data.length < 46 || data.toString("latin1", 0, 4) !== "RIFF" || data.toString("latin1", 8, 16) !== "WAVEfmt ") return null;
  const bytesPerSecond = data.readUInt32LE(28);
  if (data.readUInt32LE(16) !== 16 || data.readUInt16LE(20) !== 1 || !bytesPerSecond || data.toString("latin1", 36, 40) !== "data") return null;
  return Math.round(((data.length - 44) / bytesPerSecond) * 1000);
}

/** Short recordings that everyone in a room can choose as the sound of their notifications. */
export function createTunes({ db, now, dataDir, allow, requireMember, canSendToRoom, blockedEitherWay, appendEvent }) {
  const find = (tuneId) => db.prepare("SELECT * FROM tunes WHERE id = ?").get(tuneId);
  const file = (tuneId) => join(dataDir, "tunes", tuneId);
  const shown = (tune) => ({ id: tune.id, ownerId: tune.owner_id, ms: tune.ms, createdAt: tune.created_at });

  function removeFile(tuneId) {
    try { unlinkSync(file(tuneId)); } catch { /* already gone */ }
  }

  async function handle({ req, res, method, path, user }) {
    const list = path.match(/^\/v1\/rooms\/([^/]+)\/tunes$/);
    if (list) {
      const roomId = list[1];
      if (!requireMember(res, roomId, user.id)) return true;
      if (method === "GET") {
        const tunes = db.prepare("SELECT * FROM tunes WHERE room_id = ? ORDER BY created_at DESC").all(roomId)
          .filter((tune) => !blockedEitherWay(user.id, tune.owner_id));
        send(res, 200, { tunes: tunes.map(shown) });
        return true;
      }
      if (method !== "POST") return false;
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      if (!allow(`tune:${user.id}`, config.mediaRateLimit)) {
        sendError(res, 429, "rate_limited", "Slow down a little.");
        return true;
      }
      const data = await readBody(req, config.tuneMaxBytes);
      const ms = wavLength(data);
      if (!ms || ms > config.tuneMaxMs) {
        sendError(res, 400, "invalid_tune", "A notification sound can be up to 1.5 seconds long.");
        return true;
      }
      if (db.prepare("SELECT count(*) AS count FROM tunes WHERE room_id = ?").get(roomId).count >= config.tunesPerRoom) {
        sendError(res, 409, "too_many_tunes", "There are too many recordings. Delete some first.");
        return true;
      }
      const tune = { id: id(), room_id: roomId, owner_id: user.id, ms, created_at: now() };
      db.vault.writeFile(file(tune.id), data);
      db.prepare("INSERT INTO tunes (id, room_id, owner_id, ms, created_at) VALUES (?, ?, ?, ?, ?)").run(...Object.values(tune));
      appendEvent(roomId, user.id, "tunes.changed", {});
      send(res, 201, { tune: shown(tune) });
      return true;
    }

    const match = path.match(/^\/v1\/tunes\/([^/]+)$/);
    if (!match || !["GET", "DELETE"].includes(method)) return false;
    const tune = find(match[1]);
    if (!tune || blockedEitherWay(user.id, tune.owner_id)) {
      sendError(res, 404, "not_found", "This recording was deleted.");
      return true;
    }
    if (!requireMember(res, tune.room_id, user.id)) return true;
    if (method === "DELETE") {
      db.prepare("DELETE FROM tunes WHERE id = ?").run(tune.id);
      removeFile(tune.id);
      appendEvent(tune.room_id, user.id, "tunes.changed", {});
      send(res, 200, { ok: true });
      return true;
    }
    try {
      const data = db.vault.readFile(file(tune.id));
      res.writeHead(200, { "content-type": "audio/wav", "cache-control": "private, max-age=31536000", "x-content-type-options": "nosniff" });
      res.end(data);
    } catch { sendError(res, 404, "not_found", "This recording was deleted."); }
    return true;
  }

  /** Before an account goes, its recordings go too. */
  function forget(userId) {
    for (const tune of db.prepare("SELECT id FROM tunes WHERE owner_id = ?").all(userId)) removeFile(tune.id);
  }

  return { handle, forget };
}
