import { recordingName, refuseName } from "./recording.js";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { config } from "./config.js";
import { readBody, readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";
import { imageType } from "./stickers.js";

const MOST_MARKS = 1_500;
/** Touches during a filmed video call, which can be long. */
const MOST_FELT = 8_000;
const MOST_POINTS = 30_000;
/** A video that someone sends, with a second to spare. */
const SENT_MOST_MS = 181_000;
const PARCELS = ["application/x-hugsper-parcel", "application/x-soulbeat-parcel"];

const isVideo = (item) => item.type === "video/mp4";

export const shownMedia = (item) => ({
  id: item.id, authorId: item.author_id, text: item.text, picture: Boolean(item.type) && !isVideo(item), video: isVideo(item),
  width: item.width, height: item.height, createdAt: item.created_at,
  marked: Boolean(item.marks), voiceMs: item.voice_ms, durationMs: item.duration_ms,
  revision: item.revision ?? null, editedAt: item.edited_at ?? null, recorded: isVideo(item) && !item.sent,
});

/** The pictures, films, and words people send each other on the Media page. Live video shows the same words. */
export function createMedia({ db, now, dataDir, allow, requireMember, canSendToRoom, blockedEitherWay, appendEvent, isDiscarded, discard }) {
  const { vault, seal } = db;
  const find = (mediaId) => db.prepare("SELECT * FROM media WHERE id = ?").get(mediaId);
  const path = (mediaId, part) => join(dataDir, "media", part ? `${mediaId}.${part}` : mediaId);
  const side = (value) => Math.min(10_000, Math.max(1, Math.round(Number(value)) || 1));
  /** Films that are still arriving, by their id. */
  const uploads = new Map();

  function removeFiles(mediaId) {
    for (const part of [null, "voice", "poster"]) { try { unlinkSync(path(mediaId, part)); } catch { /* not there */ } }
  }

  /**
   * What was drawn on a picture, in the order and the time it was made, so it can be drawn again on the other side.
   * Undefined when something in it is wrong.
   */
  function readMarks(value, roomId, most = MOST_MARKS) {
    if (value == null || (Array.isArray(value) && !value.length)) return null;
    if (!Array.isArray(value) || value.length > most) return undefined;
    const number = (input, low, high) => Math.min(high, Math.max(low, Number(input) || 0));
    let points = 0;
    const marks = value.map((mark) => {
      const at = Math.round(number(mark?.at, 0, 3_600_000));
      if (mark?.kind === "line" && Array.isArray(mark.points)) {
        points += mark.points.length;
        // Each point: x, y, and the milliseconds since the line began.
        return { kind: "line", at, color: mark.color === "them" ? "them" : mark.color === "white" ? "white" : "you", width: number(mark.width, 0.002, 0.1), points: mark.points.map((point) => [number(point?.[0], 0, 1), number(point?.[1], 0, 1), Math.round(number(point?.[2], 0, 600_000))]) };
      }
      // Where the voice begins, when someone spoke while drawing.
      if (mark?.kind === "voice") return { kind: "voice", at };
      // A named touch or a tap during a filmed video call.
      if (mark?.kind === "feel" && config.allowedHaptics.includes(mark.phase)) return { kind: "feel", at, phase: mark.phase };
      if (mark?.kind === "tap") return { kind: "tap", at, force: number(mark.force, 0, 3) };
      if (mark?.kind === "sticker") {
        const art = String(mark.art || "");
        const known = art.startsWith("sticker:") ? db.prepare("SELECT 1 FROM stickers WHERE id = ? AND room_id = ?").get(art.slice(8), roomId) : art.startsWith("feeling:") ? /^feeling:[a-z]{1,20}$/.test(art) : art && art.length <= 16;
        return known ? { kind: "sticker", at, art, x: number(mark.x, 0, 1), y: number(mark.y, 0, 1), size: number(mark.size, 0.02, 1.5), turn: number(mark.turn, -7, 7) } : null;
      }
      if (mark?.kind === "touch" && ["tap", "press", "hold", "drag", "flick", "tickle"].includes(mark.gesture) && ["begin", "move", "end"].includes(mark.phase)) {
        return { kind: "touch", at, gesture: mark.gesture, phase: mark.phase, x: number(mark.x, 0, 1), y: number(mark.y, 0, 1), force: number(mark.force, 0, 1) };
      }
      return null;
    });
    return marks.includes(null) || points > MOST_POINTS ? undefined : marks;
  }

  /** A picture with everything that belongs to it: the length of the description, the description as JSON, the picture, the voice. */
  function openParcel(data) {
    if (data.length < 4) return null;
    const size = data.readUInt32BE(0);
    if (4 + size > data.length) return null;
    const about = JSON.parse(data.subarray(4, 4 + size).toString("utf8"));
    const voiceBytes = Math.max(0, Math.floor(Number(about.voiceBytes) || 0));
    const rest = data.subarray(4 + size);
    if (voiceBytes > Math.min(rest.length, config.voiceMaxBytes)) return null;
    return { about, picture: rest.subarray(0, rest.length - voiceBytes), voice: voiceBytes ? rest.subarray(rest.length - voiceBytes) : null };
  }

  function add(item) {
    db.prepare("INSERT INTO media (id, room_id, author_id, type, text, width, height, created_at, marks, voice_ms, duration_ms, sent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(item.id, item.room_id, item.author_id, item.type, seal(item.text), item.width, item.height, item.created_at, item.marks ? seal(JSON.stringify(item.marks)) : null, item.voice_ms, item.duration_ms, item.sent ?? null);
    // The words stay out of the event, so deleting them later really deletes them.
    item.revision = appendEvent(item.room_id, item.author_id, "media.added", { mediaId: item.id, picture: Boolean(item.type) && !isVideo(item), video: isVideo(item) || undefined }).revision;
    db.prepare("UPDATE media SET revision = ? WHERE id = ?").run(item.revision, item.id);
  }

  const blank = (roomId, userId, mediaId = id()) => ({
    id: mediaId, room_id: roomId, author_id: userId, type: null, text: "", width: null, height: null, created_at: now(), marks: null, voice_ms: null, duration_ms: null,
  });

  async function receiveFilm({ req, res, method, url, user, roomId, uploadId }) {
    if (method === "POST" && !uploadId) {
      const about = await readJson(req);
      for (const [key, upload] of uploads) {
        if (now() - upload.at < 60 * 60_000) continue;
        uploads.delete(key);
        removeFiles(key);
      }
      const item = { ...blank(roomId, user.id), type: "video/mp4", text: String(about.text || "").trim().slice(0, 1_000), width: side(about.width), height: side(about.height), duration_ms: Math.max(0, Math.round(Number(about.durationMs) || 0)) };
      if (about.sent === true) {
        if (item.duration_ms > SENT_MOST_MS) {
          sendError(res, 400, "too_long", "A video can be 3 minutes long.");
          return true;
        }
        item.sent = 1;
        item.voice_ms = Math.max(0, Math.round(Number(about.voiceMs) || 0)) || null;
      }
      // Named by the one who recorded it. All films are recordings.
      const name = recordingName(about.id);
      if (!name) return refuseName(res, about.id);
      const known = find(name), other = known ?? uploads.get(name)?.item;
      // A name that is taken could overwrite a file.
      if (other && (other.author_id !== user.id || other.room_id !== roomId)) return refuseName(res, name);
      if (known) {
        // The app then deletes its own copy, so this is said only when all of it is here.
        sendError(res, 409, "taken", "This video is already here.");
        return true;
      }
      if (isDiscarded(roomId, name)) return gone(res);
      removeFiles(name);
      item.id = name;
      uploads.set(item.id, { item, next: 0, bytes: 0, at: now() });
      send(res, 201, { id: item.id });
      return true;
    }
    if (isDiscarded(roomId, uploadId)) return gone(res);
    const upload = uploads.get(uploadId);
    if (!upload || upload.item.author_id !== user.id || upload.item.room_id !== roomId) {
      sendError(res, 404, "not_found", "Start sending the video again.");
      return true;
    }
    upload.at = now();
    if (method === "PUT") {
      const part = url.searchParams.get("part");
      const data = await readBody(req, config.videoPartMaxBytes);
      // While this part was on its way, someone discarded the film, or it was begun again.
      if (isDiscarded(roomId, uploadId)) return gone(res);
      if (uploads.get(uploadId) !== upload) {
        sendError(res, 404, "not_found", "Start sending the video again.");
        return true;
      }
      if (part === "poster") {
        if (!imageType(data)) {
          sendError(res, 400, "invalid_media", "The preview is not a picture.");
          return true;
        }
        vault.writeFile(path(uploadId, "poster"), data);
      } else if (part === "voice" && upload.item.sent) {
        vault.writeFile(path(uploadId, "voice"), data);
        upload.voice = true;
      } else if (part === "marks") {
        // What was felt during the call. A film without it is better than no film.
        try { upload.item.marks = readMarks(JSON.parse(data.toString("utf8")), roomId, MOST_FELT) ?? null; } catch { /* not readable */ }
      } else if (Number(part) === upload.next) {
        upload.bytes += data.length;
        if (upload.bytes > config.videoMaxBytes) {
          uploads.delete(uploadId);
          removeFiles(uploadId);
          sendError(res, 413, "too_large", "This video is too large.");
          return true;
        }
        vault.appendFile(path(uploadId), data, upload.next);
        upload.next += 1;
      }
      // A part that was sent twice, because the answer got lost, is fine.
      send(res, 200, { next: upload.next });
      return true;
    }
    if (method === "POST") {
      if (!upload.next || !canSendToRoom(roomId, user.id)) {
        sendError(res, 400, "invalid_media", "The video is empty.");
        return true;
      }
      uploads.delete(uploadId);
      if (!upload.voice) upload.item.voice_ms = null;
      upload.item.created_at = now();
      add(upload.item);
      send(res, 201, { item: shownMedia(upload.item) });
      return true;
    }
    return false;
  }

  /** Someone discarded a film before all of it was here. */
  function dropUpload(roomId, uploadId) {
    if (uploads.get(uploadId)?.item.room_id !== roomId) return false;
    uploads.delete(uploadId);
    removeFiles(uploadId);
    return true;
  }

  function gone(res) {
    sendError(res, 410, "discarded", "This recording was discarded.");
    return true;
  }

  async function handle({ req, res, method, path: route, url, user }) {
    const list = route.match(/^\/v1\/rooms\/([^/]+)\/media(?:\/films(?:\/([^/]+))?)?$/);
    if (list) {
      const roomId = list[1];
      if (!requireMember(res, roomId, user.id)) return true;
      if (method === "GET" && !route.includes("/films")) {
        const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
        const items = db.prepare("SELECT * FROM media WHERE room_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT 60").all(roomId, before);
        send(res, 200, {
          items: items.filter((item) => item.author_id === user.id || !blockedEitherWay(user.id, item.author_id)).map(shownMedia),
          more: items.length === 60,
        });
        return true;
      }
      if (!["POST", "PUT"].includes(method)) return false;
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      if (route.includes("/films")) return receiveFilm({ req, res, method, url, user, roomId, uploadId: list[2] });
      if (method !== "POST") return false;
      if (!allow(`media:${user.id}`, config.mediaRateLimit)) {
        sendError(res, 429, "rate_limited", "Slow down a little.");
        return true;
      }
      const item = blank(roomId, user.id);
      const type = String(req.headers["content-type"] || "");
      if (type.startsWith("application/json")) {
        item.text = String((await readJson(req)).text || "").trim().slice(0, 1_000);
        if (!item.text) {
          sendError(res, 400, "invalid_media", "Write a few words first.");
          return true;
        }
      } else {
        const isParcel = PARCELS.some((parcel) => type.startsWith(parcel));
        const data = await readBody(req, config.mediaMaxBytes + (isParcel ? config.voiceMaxBytes : 0));
        const parcel = isParcel ? openParcel(data) : { about: { text: url.searchParams.get("text"), width: url.searchParams.get("w"), height: url.searchParams.get("h") }, picture: data, voice: null };
        item.type = parcel && imageType(parcel.picture);
        item.marks = parcel && readMarks(parcel.about.marks, roomId);
        if (!item.type || item.marks === undefined) {
          sendError(res, 400, "invalid_media", item.type ? "The drawing cannot be read." : "Only pictures can be sent here.");
          return true;
        }
        item.text = String(parcel.about.text || "").trim().slice(0, 1_000);
        item.width = side(parcel.about.width);
        item.height = side(parcel.about.height);
        vault.writeFile(path(item.id), parcel.picture);
        if (parcel.voice) {
          vault.writeFile(path(item.id, "voice"), parcel.voice);
          item.voice_ms = Math.max(0, Math.round(Number(parcel.about.voiceMs) || 0));
        }
      }
      add(item);
      send(res, 201, { item: shownMedia(item) });
      return true;
    }

    const match = route.match(/^\/v1\/media\/([^/]+)(?:\/(marks|voice|poster))?$/);
    if (!match) return false;
    const item = find(match[1]), part = match[2];
    if (!item || (item.author_id !== user.id && blockedEitherWay(user.id, item.author_id))) {
      sendError(res, 404, "not_found", "This was deleted.");
      return true;
    }
    if (!requireMember(res, item.room_id, user.id)) return true;
    if (method === "GET" && part === "marks") {
      send(res, 200, { marks: item.marks ? JSON.parse(item.marks) : [] });
      return true;
    }
    if (method === "GET" && !part && isVideo(item)) {
      if (!existsSync(path(item.id))) {
        sendError(res, 404, "not_found", "This was deleted.");
        return true;
      }
      res.writeHead(200, { "content-type": "video/mp4", "cache-control": "private, max-age=31536000", "x-content-type-options": "nosniff" });
      // At the pace of the receiver.
      await pipeline(Readable.from(vault.readParts(path(item.id))), res).catch(() => {});
      return true;
    }
    if (method === "GET") {
      let data;
      try { data = vault.readFile(path(item.id, part)); } catch {
        sendError(res, 404, "not_found", "This was deleted.");
        return true;
      }
      const type = part === "voice" ? "audio/mp4" : part === "poster" ? "image/jpeg" : item.type;
      res.writeHead(200, { "content-type": type, "content-length": data.length, "cache-control": "private, max-age=31536000", "x-content-type-options": "nosniff" });
      res.end(data);
      return true;
    }
    if (method === "PATCH" && !part) {
      if (item.author_id !== user.id) {
        sendError(res, 403, "forbidden", "Only the person who sent this can change it.");
        return true;
      }
      if (!canSendToRoom(item.room_id, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      const text = String((await readJson(req)).text || "").trim().slice(0, 1_000);
      // The other one may have deleted it while the words were on their way.
      if (!find(item.id)) {
        sendError(res, 404, "not_found", "This was deleted.");
        return true;
      }
      if (!text && !item.type) {
        sendError(res, 400, "invalid_media", "Write a few words first.");
        return true;
      }
      const editedAt = now();
      db.prepare("UPDATE media SET text = ?, edited_at = ? WHERE id = ?").run(seal(text), editedAt, item.id);
      appendEvent(item.room_id, user.id, "media.changed", { mediaId: item.id });
      send(res, 200, { item: shownMedia({ ...item, text, edited_at: editedAt }) });
      return true;
    }
    if (method === "DELETE" && !part) {
      // Either of the two can delete it, for both, whoever sent it.
      if (isVideo(item)) discard(item.room_id, item.id);
      db.prepare("DELETE FROM media WHERE id = ?").run(item.id);
      removeFiles(item.id);
      appendEvent(item.room_id, user.id, "media.changed", { mediaId: item.id, removed: true });
      send(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  /** Before an account goes, its pictures go too. */
  function forget(userId) {
    for (const item of db.prepare("SELECT id FROM media WHERE author_id = ?").all(userId)) removeFiles(item.id);
    for (const [key, upload] of uploads) {
      if (upload.item.author_id !== userId) continue;
      uploads.delete(key);
      removeFiles(key);
    }
  }

  return { handle, dropUpload, forget };
}
