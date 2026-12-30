import { join } from "node:path";
import { config } from "./config.js";
import { forgetFiles, forgetLooseStickers } from "./forget.js";
import { readBody, readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";
import { wavLength } from "./tunes.js";

/** What the file says it is, not what the sender says. */
export function imageType(data) {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("latin1"))) return "image/gif";
  return null;
}

/**
 * Pictures and GIFs that a room shares as stickers, the messages that carry them, and each person's own circle.
 *
 * `art` is what a message or stamp shows: an emoji, `feeling:<name>`, or `sticker:<id>`.
 */
export function createStickers({ db, now, dataDir, allow, requireMember, canSendToRoom, blockedEitherWay, appendEvent, sharedRoom, workoutKind = () => null }) {
  const find = (stickerId) => db.prepare("SELECT * FROM stickers WHERE id = ?").get(stickerId);
  const file = (sticker) => join(dataDir, "stickers", sticker.id);
  /** On the page of this person. */
  const isOwn = (stickerId, userId) => Boolean(db.prepare("SELECT 1 FROM sticker_pages WHERE sticker_id = ? AND user_id = ?").get(stickerId, userId));
  /** `own` also tells an app that this server has a page for each person, and sounds. */
  const shown = (sticker, userId) => ({
    id: sticker.id, ownerId: sticker.owner_id, animated: sticker.type === "image/gif", createdAt: sticker.created_at,
    own: isOwn(sticker.id, userId), ...(sticker.sound_ms ? { soundMs: sticker.sound_ms } : {}),
  });
  const put = (stickerId, userId) => {
    db.prepare("INSERT OR IGNORE INTO sticker_pages (sticker_id, user_id, added_at) VALUES (?, ?, ?)").run(stickerId, userId, now());
    // Taken back on purpose, it is itself again.
    db.prepare("DELETE FROM sticker_follows WHERE user_id = ? AND earlier_id = ?").run(userId, stickerId);
  };
  const people = (roomId) => db.prepare("SELECT user_id FROM memberships WHERE room_id = ?").all(roomId).map((row) => row.user_id);
  /** No room left on the page of one of them. */
  const isFull = (roomId, userIds) => userIds.some((userId) => db.prepare("SELECT count(*) AS count FROM sticker_pages JOIN stickers ON stickers.id = sticker_id WHERE room_id = ? AND user_id = ?")
    .get(roomId, userId).count >= config.stickersPerPage);
  const isRoomFull = (roomId) => db.prepare("SELECT count(*) AS count FROM stickers WHERE room_id = ?").get(roomId).count >= config.stickersPerRoom;
  const full = (res) => sendError(res, 409, "too_many_stickers", "There are too many stickers. Delete some first.");
  const changed = (roomId, userId, isOnlyMine) => appendEvent(roomId, userId, "stickers.changed", isOnlyMine ? { to: userId } : {});
  const rooms = (userId) => db.prepare("SELECT room_id FROM memberships WHERE user_id = ?").all(userId).map((row) => row.room_id);

  /** The sticker that took the place of this one for this person. An app may still know only the earlier one. */
  const follow = (stickerId, userId) => db.prepare("SELECT sticker_id AS id FROM sticker_follows WHERE user_id = ? AND earlier_id = ?").get(userId, stickerId)?.id ?? stickerId;

  /** Undefined when it is not allowed, null when there is none. */
  function readArt(value, roomIds) {
    const art = String(value || "").trim();
    if (!art) return null;
    if (art.startsWith("sticker:")) return roomIds.includes(find(art.slice(8))?.room_id) ? art : undefined;
    if (art.startsWith("feeling:")) return /^feeling:[a-z]{1,20}$/.test(art) ? art : undefined;
    return art.length <= 16 ? art : undefined;
  }

  /** Undefined when something in it is not allowed. */
  function readMessage(body, roomIds, userId) {
    const text = String(body?.text || "").trim().slice(0, 80);
    const said = String(body?.art || "").trim();
    const art = readArt(said.startsWith("sticker:") && !find(said.slice(8)) ? `sticker:${follow(said.slice(8), userId)}` : said, roomIds);
    const haptic = body?.haptic ? String(body.haptic) : null;
    if (art === undefined || (haptic && !config.allowedHaptics.includes(haptic)) || (!text && !art)) return undefined;
    // Only a recording of one's own. Someone else's is left out when their message is sent back.
    const sound = body?.voice ? findSound(String(body.voice)) : null;
    // The sound that belongs to the sticker. A sticker never changes, so this stays true.
    const stickerMs = art?.startsWith("sticker:") ? find(art.slice(8)).sound_ms : null;
    // Only one of them is heard, and the words that were recorded for this message come first.
    const heard = sound?.owner_id === userId ? { voice: sound.id, voiceMs: sound.ms } : stickerMs ? { stickerMs } : {};
    return { text, art, haptic, ...heard };
  }

  /** `tint` shows the picture in the colours of the owner's app. It is not sent with the message. */
  function readPlace(place, roomIds, userId) {
    const art = String(place?.art || "");
    // An app that did not hear of a changed sound yet must not bring the earlier sticker back.
    const message = readMessage(art.startsWith("sticker:") ? { ...place, art: `sticker:${follow(art.slice(8), userId)}` } : place, roomIds, userId);
    return message?.art && place.tint === true ? { ...message, tint: true } : message;
  }

  const findSound = (soundId) => db.prepare("SELECT * FROM sounds WHERE id = ?").get(soundId);
  const soundFile = (soundId) => join(dataDir, "sounds", soundId);

  /** A few spoken words that belong to a place in the circle. */
  async function handleSound({ req, res, method, path, user }) {
    if (method === "POST" && path === "/v1/sounds") {
      if (!allow(`sound:${user.id}`, config.mediaRateLimit)) {
        sendError(res, 429, "rate_limited", "Slow down a little.");
        return true;
      }
      const data = await readBody(req, 600_000);
      const ms = Math.round(Number(req.headers["x-duration-ms"]) || 0);
      if (data.length < 100 || data.subarray(4, 8).toString("latin1") !== "ftyp" || ms < 200 || ms > config.soundMaxMs) {
        sendError(res, 400, "invalid_sound", "Record up to 15 seconds.");
        return true;
      }
      const soundId = id();
      db.vault.writeFile(soundFile(soundId), data);
      db.prepare("INSERT INTO sounds (id, owner_id, ms, created_at) VALUES (?, ?, ?, ?)").run(soundId, user.id, ms, now());
      send(res, 201, { voice: soundId, voiceMs: ms });
      return true;
    }
    const match = path.match(/^\/v1\/sounds\/([^/]+)$/);
    if (method !== "GET" || !match) return false;
    const sound = findSound(match[1]);
    // Only where it was sent. The same words can be in the circle for someone in another room.
    const mayHear = sound && (sound.owner_id === user.id || (!blockedEitherWay(user.id, sound.owner_id)
      && db.prepare("SELECT room_id FROM sound_rooms WHERE sound_id = ?").all(sound.id).some((row) => sharedRoom(user.id, sound.owner_id, row.room_id))));
    try {
      if (!mayHear) throw new Error("not for this person");
      const data = db.vault.readFile(soundFile(sound.id));
      res.writeHead(200, { "content-type": "audio/mp4", "cache-control": "private, max-age=31536000", "x-content-type-options": "nosniff" });
      res.end(data);
    } catch { sendError(res, 404, "not_found", "This recording was deleted."); }
    return true;
  }

  /** Changes the places around the heart of one person that show this sticker. `change` returns the new place, or null for the usual one. */
  function changePlaces(userId, stickerId, change) {
    const row = db.prepare("SELECT places FROM circles WHERE user_id = ?").get(userId);
    if (!row?.places.includes(stickerId)) return;
    const places = JSON.parse(row.places).map((place) => (place?.art === `sticker:${stickerId}` ? change(place) : place));
    db.prepare("UPDATE circles SET places = ? WHERE user_id = ?").run(db.seal(JSON.stringify(places)), userId);
  }

  /** The same picture with another sound, or with none. It is on nobody's page yet. */
  function copy(sticker, sound, ms, ownerId, madeOf = null) {
    const fresh = { ...sticker, id: id(), owner_id: ownerId, created_at: now(), sound_ms: ms, made_of: madeOf, silenced: sound ? null : 1 };
    db.vault.writeFile(file(fresh), db.vault.readFile(file(sticker)));
    if (sound) db.vault.writeFile(`${file(fresh)}.sound`, sound);
    db.prepare("INSERT INTO stickers (id, room_id, owner_id, type, created_at, paged, sound_ms, made_of, silenced) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)")
      .run(fresh.id, fresh.room_id, fresh.owner_id, fresh.type, fresh.created_at, ms, fresh.made_of, fresh.silenced);
    return fresh;
  }

  /**
   * Gives a sticker another sound, or none. This makes a new sticker in its place on the page of this person: what was already sent
   * keeps the old one, and whatever a device has once loaded stays right.
   */
  function withSound(sticker, sound, ms, userId, madeOf = null) {
    const fresh = copy(sticker, sound, ms, userId, madeOf);
    put(fresh.id, userId);
    // It keeps its place on the page.
    db.prepare("UPDATE sticker_pages SET added_at = coalesce((SELECT added_at FROM sticker_pages WHERE sticker_id = ? AND user_id = ?), added_at) WHERE sticker_id = ? AND user_id = ?")
      .run(sticker.id, userId, fresh.id, userId);
    db.prepare("DELETE FROM sticker_pages WHERE sticker_id = ? AND user_id = ?").run(sticker.id, userId);
    changePlaces(userId, sticker.id, ({ stickerMs, ...place }) => ({ ...place, art: `sticker:${fresh.id}`, ...(ms && !place.voice ? { stickerMs: ms } : {}) }));
    db.prepare("UPDATE sticker_follows SET sticker_id = ? WHERE sticker_id = ? AND user_id = ?").run(fresh.id, sticker.id, userId);
    db.prepare("INSERT OR REPLACE INTO sticker_follows (user_id, earlier_id, sticker_id) VALUES (?, ?, ?)").run(userId, sticker.id, fresh.id);
    forgetLooseStickers(db, dataDir, now(), sticker.id);
    return fresh;
  }

  const wordsOf = (sticker) => sticker.made_of?.split(":")[1];

  /**
   * Words that were recorded for a place are also the sound of its sticker on the own page, unless that has one of its own or was
   * silenced. Then the sticker sounds the same wherever it is used. Without the file of the words, nothing changes.
   */
  function soundsFromPlaces(userId) {
    const row = db.prepare("SELECT places FROM circles WHERE user_id = ?").get(userId);
    const places = row ? JSON.parse(row.places) : [], changedRooms = new Set();
    // Read again each time: the change before may have replaced this sticker too.
    const current = (index) => JSON.parse(db.prepare("SELECT places FROM circles WHERE user_id = ?").get(userId).places)[index];
    for (const index of places.keys()) {
      const place = current(index);
      if (!place?.voice || !place.art?.startsWith("sticker:")) continue;
      const sticker = find(place.art.slice(8)), sound = findSound(place.voice);
      if (!sticker || sticker.silenced || sound?.owner_id !== userId || !isOwn(sticker.id, userId) || isRoomFull(sticker.room_id)) continue;
      if (!rooms(userId).includes(sticker.room_id) || blockedEitherWay(userId, sticker.owner_id)) continue;
      // Recorded for the sticker itself, or for another place that still has these words.
      if (sticker.sound_ms && (!wordsOf(sticker) || places.some((_, other) => current(other)?.voice === wordsOf(sticker)))) continue;
      let data;
      try { data = db.vault.readFile(soundFile(sound.id)); } catch { continue; }
      withSound(sticker, data, sound.ms, userId, `${sticker.id}:${sound.id}`);
      changedRooms.add(sticker.room_id);
    }
    for (const roomId of changedRooms) changed(roomId, userId, true);
  }

  /** What the person heard with a message: the sticker itself, or the picture with the words that were spoken for it. */
  function asHeard(sticker, revision, userId) {
    const row = db.prepare("SELECT payload FROM events WHERE revision = ? AND room_id = ? AND type = 'message'").get(Number(revision) || 0, sticker.room_id);
    const message = row ? JSON.parse(row.payload) : null;
    const sound = message?.art === `sticker:${sticker.id}` && message.voice ? findSound(message.voice) : null;
    if (!sound || wordsOf(sticker) === sound.id || blockedEitherWay(userId, sound.owner_id)) return sticker;
    const madeOf = `${sticker.id}:${sound.id}`;
    const known = db.prepare("SELECT * FROM stickers WHERE room_id = ? AND made_of = ?").get(sticker.room_id, madeOf);
    if (known) return known;
    if (isRoomFull(sticker.room_id)) return null;
    // It belongs to whoever spoke, so that it goes with their account.
    try { return copy(sticker, db.vault.readFile(soundFile(sound.id)), sound.ms, sound.owner_id, madeOf); } catch { return sticker; }
  }

  async function handle({ req, res, method, path, user }) {
    if (path.startsWith("/v1/sounds")) return handleSound({ req, res, method, path, user });
    const page = req.headers["x-sticker-page"];
    const said = path.match(/^\/v1\/rooms\/([^/]+)\/messages\/(\d{1,15})$/);
    if (said && method === "DELETE") {
      const [, roomId, revision] = said;
      if (!requireMember(res, roomId, user.id)) return true;
      // Either of the two can delete it, for both. The room is part of the question, so no other room can be reached.
      const message = db.prepare("SELECT actor_id, payload FROM events WHERE revision = ? AND room_id = ? AND type = 'message'").get(Number(revision), roomId);
      if (!message || (message.actor_id !== user.id && blockedEitherWay(user.id, message.actor_id))) {
        sendError(res, 404, "not_found", "This was deleted.");
        return true;
      }
      // The words are in the event itself. Its receipts go with it.
      db.prepare("DELETE FROM events WHERE revision = ?").run(Number(revision));
      // Its picture too, unless someone keeps it or it is somewhere else in the room.
      const { art, voice } = JSON.parse(message.payload);
      // Spoken words can be heard in this room only as long as a message here has them.
      if (voice && !db.prepare("SELECT payload FROM events WHERE room_id = ? AND type = 'message'").all(roomId).some((row) => JSON.parse(row.payload).voice === voice)) {
        db.prepare("DELETE FROM sound_rooms WHERE sound_id = ? AND room_id = ?").run(voice, roomId);
      }
      if (art?.startsWith("sticker:")) forgetLooseStickers(db, dataDir, now(), art.slice(8));
      appendEvent(roomId, user.id, "message.removed", { revision: Number(revision), removed: true });
      send(res, 200, { ok: true });
      return true;
    }
    const list = path.match(/^\/v1\/rooms\/([^/]+)\/(stickers|messages)$/);
    if (list) {
      const [, roomId, what] = list;
      if (!requireMember(res, roomId, user.id)) return true;
      if (method === "GET" && what === "stickers") {
        const stickers = db.prepare("SELECT stickers.* FROM stickers JOIN sticker_pages ON sticker_id = stickers.id WHERE room_id = ? AND user_id = ? ORDER BY added_at DESC, stickers.rowid DESC").all(roomId, user.id)
          .filter((sticker) => !blockedEitherWay(user.id, sticker.owner_id));
        send(res, 200, { stickers: stickers.map((sticker) => shown(sticker, user.id)), maxBytes: config.stickerMaxBytes });
        return true;
      }
      if (method !== "POST") return false;
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      if (what === "messages") {
        if (!allow(`react:${user.id}`, config.reactionRateLimit)) {
          sendError(res, 429, "rate_limited", "Slow down a little.");
          return true;
        }
        const body = await readJson(req);
        const message = readMessage(body, [roomId], user.id);
        if (!message) {
          sendError(res, 400, "invalid_message", "Add a picture or a few words first.");
          return true;
        }
        // An answer from the notification about a workout says which one it means.
        const about = body.about == null ? null : workoutKind(roomId, user.id, body.about);
        if (about) {
          message.about = about;
          // The app tries again when the network breaks off. The same words about the same workout are one message.
          const same = db.prepare("SELECT * FROM events WHERE room_id = ? AND actor_id = ? AND type = 'message' AND revision > ?").all(roomId, user.id, body.about)
            .map((row) => ({ revision: row.revision, roomId, actorId: row.actor_id, type: row.type, payload: JSON.parse(row.payload), createdAt: row.created_at }))
            .find((event) => event.payload.about === about && event.payload.text === message.text);
          if (same) {
            send(res, 200, { event: same });
            return true;
          }
        }
        if (message.voice) db.prepare("INSERT OR IGNORE INTO sound_rooms (sound_id, room_id) VALUES (?, ?)").run(message.voice, roomId);
        send(res, 201, { event: appendEvent(roomId, user.id, "message", message) });
        return true;
      }
      // "none" is only for a message. An earlier app says nothing: there the stickers belong to both.
      const pages = page === "none" ? [] : page === "own" ? [user.id] : people(roomId);
      if (page === "none" && !allow(`sticker:${user.id}`, config.mediaRateLimit)) {
        sendError(res, 429, "rate_limited", "Slow down a little.");
        return true;
      }
      const data = await readBody(req, config.stickerMaxBytes);
      const type = imageType(data);
      if (!type) {
        sendError(res, 400, "invalid_sticker", "Use a picture or a GIF.");
        return true;
      }
      if (isFull(roomId, pages) || isRoomFull(roomId)) {
        full(res);
        return true;
      }
      const sticker = { id: id(), room_id: roomId, owner_id: user.id, type, created_at: now() };
      db.vault.writeFile(file(sticker), data);
      db.prepare("INSERT INTO stickers (id, room_id, owner_id, type, created_at, paged) VALUES (?, ?, ?, ?, ?, 1)").run(...Object.values(sticker));
      for (const userId of pages) put(sticker.id, userId);
      if (pages.length) changed(roomId, user.id, page === "own");
      send(res, 201, { sticker: shown(sticker, user.id) });
      return true;
    }

    const match = path.match(/^\/v1\/stickers\/([^/]+)(\/sound|\/about)?$/);
    if (match) {
      const sticker = find(match[1]);
      if (!sticker || blockedEitherWay(user.id, sticker.owner_id)) {
        sendError(res, 404, "not_found", "This sticker was deleted.");
        return true;
      }
      if (!requireMember(res, sticker.room_id, user.id)) return true;
      const part = match[2];
      if (method === "GET" && part === "/about") {
        send(res, 200, { sticker: shown(sticker, user.id) });
        return true;
      }
      if (method === "GET") {
        let data;
        try { data = db.vault.readFile(`${file(sticker)}${part ? ".sound" : ""}`); } catch {
          sendError(res, 404, "not_found", part ? "This sticker has no sound." : "This sticker was deleted.");
          return true;
        }
        const type = !part ? sticker.type : data.toString("latin1", 0, 4) === "RIFF" ? "audio/wav" : "audio/mp4";
        res.writeHead(200, { "content-type": type, "cache-control": "private, max-age=31536000", "x-content-type-options": "nosniff" });
        res.end(data);
        return true;
      }
      const adds = part === "/sound" ? method === "POST" : !part && method === "PATCH";
      if (adds && !canSendToRoom(sticker.room_id, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      // From a message to the own page.
      if (method === "PATCH" && !part) {
        // `message` is the one it was heard with. An earlier app does not say it, and gets the sticker alone.
        const { own, message } = await readJson(req);
        if (own !== true) {
          sendError(res, 400, "invalid_sticker", "Say what should change.");
          return true;
        }
        const alreadyFull = isFull(sticker.room_id, [user.id]);
        const kept = message == null || (alreadyFull && !isOwn(sticker.id, user.id)) ? sticker : asHeard(sticker, message, user.id);
        if (kept && !isOwn(kept.id, user.id)) {
          if (alreadyFull) {
            if (kept.id !== sticker.id) forgetLooseStickers(db, dataDir, now(), kept.id);
            full(res);
            return true;
          }
          put(kept.id, user.id);
          changed(kept.room_id, user.id, true);
        }
        if (kept) send(res, 200, { sticker: shown(kept, user.id) }); else full(res);
        return true;
      }
      if (method === "POST" && part === "/sound") {
        if (!allow(`sound:${user.id}`, config.mediaRateLimit)) {
          sendError(res, 429, "rate_limited", "Slow down a little.");
          return true;
        }
        const data = await readBody(req, 600_000);
        const ms = !data.length ? null : wavLength(data) ?? (data.toString("latin1", 4, 8) === "ftyp" ? Math.round(Number(req.headers["x-duration-ms"]) || 0) : 0);
        if (ms !== null && (ms < 100 || ms > config.soundMaxMs)) {
          sendError(res, 400, "invalid_sound", "A sound for a sticker can be up to 15 seconds long.");
          return true;
        }
        // Someone may have deleted or changed it while the sound came in.
        if (!find(sticker.id)) {
          sendError(res, 404, "not_found", "This sticker was deleted.");
          return true;
        }
        // For a message that is being written. On the own page it changes there, wherever it was asked for.
        const isLoose = page === "none" && !isOwn(sticker.id, user.id);
        if ((!isLoose && !isOwn(sticker.id, user.id) && isFull(sticker.room_id, [user.id])) || isRoomFull(sticker.room_id)) {
          full(res);
          return true;
        }
        if (isLoose) {
          const fresh = copy(sticker, data.length ? data : null, ms, user.id);
          forgetLooseStickers(db, dataDir, now(), sticker.id);
          send(res, 201, { sticker: shown(fresh, user.id) });
          return true;
        }
        const fresh = withSound(sticker, data.length ? data : null, ms, user.id);
        changed(sticker.room_id, user.id, true);
        send(res, 201, { sticker: shown(fresh, user.id) });
        return true;
      }
      if (method === "DELETE" && !part) {
        // Everything that already shows it keeps it. It goes for good with the last of them.
        for (const userId of page === "own" ? [user.id] : people(sticker.room_id)) {
          db.prepare("DELETE FROM sticker_pages WHERE sticker_id = ? AND user_id = ?").run(sticker.id, userId);
          if (page !== "own") changePlaces(userId, sticker.id, () => null);
        }
        forgetLooseStickers(db, dataDir, now(), sticker.id);
        changed(sticker.room_id, user.id, page === "own");
        send(res, 200, { ok: true });
        return true;
      }
      return false;
    }

    // The eight places around the heart. An empty place shows its usual feeling.
    if (path === "/v1/circle") {
      if (method === "PUT") {
        const body = await readJson(req);
        const roomIds = rooms(user.id);
        const places = Array.isArray(body.places) ? body.places.slice(0, 8).map((place) => (place ? readPlace(place, roomIds, user.id) : null)) : [undefined];
        if (places.includes(undefined)) {
          sendError(res, 400, "invalid_circle", "Something in the circle cannot be used.");
          return true;
        }
        db.prepare("INSERT INTO circles (user_id, places) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET places = excluded.places")
          .run(user.id, db.seal(JSON.stringify(places)));
      } else if (method !== "GET") {
        return false;
      }
      soundsFromPlaces(user.id);
      const row = db.prepare("SELECT places FROM circles WHERE user_id = ?").get(user.id);
      const places = row ? JSON.parse(row.places) : [];
      const roomIds = rooms(user.id);
      const usable = (place) => place && (!place.art?.startsWith("sticker:") || roomIds.includes(find(place.art.slice(8))?.room_id));
      send(res, 200, { places: Array.from({ length: 8 }, (_, index) => (usable(places[index]) ? places[index] : null)) });
      return true;
    }
    return false;
  }

  /** Before an account goes, its pictures go too. */
  function forget(userId) {
    for (const table of ["stickers", "sounds"]) forgetFiles(db, dataDir, table, "owner_id", userId);
  }

  return { handle, forget };
}
