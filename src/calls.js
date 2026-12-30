import { config } from "./config.js";
import { readBody, readJson, send, sendError } from "./http.js";

/** Older pictures are left out, or they would hold up newer ones and the voice on a slow connection. */
const VIDEO_MAX_AGE_MS = 1_200;
/** How often a complete picture is asked for. It is large, so asking again too soon makes a slow connection slower. */
const KEY_AGAIN_MS = 1_000;
/** A phone that needs longer than this to take in an answer and ask again is behind. */
const BEHIND_AFTER_MS = 300;
/** The camera's app sends less when its requests take longer than 0.6 seconds, so it waits that long for someone behind. */
const HOLD_MS = 650;
const VIDEO_MAX_BYTES = 8_000_000;
const MOST_DRAWINGS = 4_000;
/** A person can send two pictures at once: `video`, and `share` for the camera that points at something. */
const PICTURES = ["video", "share"];

/**
 * Whether a complete picture is in a piece of video. The others show only what changed since the last one.
 * Each picture: the length of the rest (4 bytes), 1 if it is complete, its number and time (4 bytes each), and more.
 * Says null for anything else.
 */
function hasKey(data) {
  let found = false, spot = 0;
  while (spot + 5 <= data.length) {
    if (data[spot + 4] & 1) found = true;
    spot += 4 + data.readUInt32BE(spot);
  }
  return spot === data.length && spot > 0 ? found : null;
}

/**
 * Live video. Encoded pictures pass through memory and are never stored.
 *
 * Only people who are in the call can fetch it, so nobody watches unseen. What is drawn on the glass
 * takes the same way as the video, because passing events can get lost between two long polls.
 */
export function createCalls({ requireMember, canSendToRoom, blockedEitherWay, appendEvent, isSilent, now }) {
  const calls = new Map();

  function callIn(roomId) {
    if (!calls.has(roomId)) calls.set(roomId, { people: new Map(), video: [], drawn: [], view: null, still: null, stage: null, nextSeq: 1, waiters: new Set(), wantsKey: new Set(), askedAt: new Map(), leftOut: new Map() });
    return calls.get(roomId);
  }

  function removePerson(roomId, userId) {
    const call = calls.get(roomId);
    if (!call?.people.delete(userId)) return false;
    call.video = call.video.filter((chunk) => chunk.userId !== userId);
    if (call.stage?.userId === userId) call.stage = null;
    if (call.people.size === 0) calls.delete(roomId);
    for (const wake of [...call.waiters]) wake();
    appendEvent(roomId, userId, "call.left", {});
    return true;
  }

  /** Takes away pictures that are too old, and remembers up to where, because what follows needs a complete one. */
  function dropOld(call) {
    let size = call.video.reduce((sum, item) => sum + item.data.length, 0);
    while (call.video.length && (now() - call.video[0].at >= VIDEO_MAX_AGE_MS || size > VIDEO_MAX_BYTES)) {
      const { userId, kind, seq, data } = call.video.shift();
      call.leftOut.set(`${userId}:${kind}`, seq);
      size -= data.length;
    }
  }

  /** The pictures of one camera after `after` that can be shown: all, or from a complete one on if some before were left out. */
  function picturesOf(call, source, after) {
    const waiting = call.video.filter((chunk) => chunk.seq > after && `${chunk.userId}:${chunk.kind}` === source);
    if (!(call.leftOut.get(source) > after)) return waiting;
    const start = waiting.findLastIndex((chunk) => chunk.isKey);
    return start >= 0 ? waiting.slice(start) : waiting.filter((chunk) => chunk.isKey === null);
  }

  function askForKey(call, source, after) {
    if (call.video.some((chunk) => chunk.isKey && chunk.seq > after && `${chunk.userId}:${chunk.kind}` === source)) return;
    if (now() - (call.askedAt.get(source) ?? 0) >= KEY_AGAIN_MS) call.wantsKey.add(source);
  }

  const isBehind = (person) => person.answeredAt && now() - person.answeredAt > BEHIND_AFTER_MS && now() - person.answeredAt < 3_000;

  /** Waits while someone else in the call is behind, so that the camera notices and sends less. */
  async function waitForOthers(call, userId) {
    const until = now() + HOLD_MS;
    while (now() < until && [...call.people.values()].some((person) => person.userId !== userId && isBehind(person))) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  function endSilent() {
    // An app that closed without saying goodbye does not stay in the call.
    for (const [roomId, call] of [...calls]) for (const person of [...call.people.values()]) if (isSilent(person)) removePerson(roomId, person.userId);
  }

  function people(roomId, viewerId) {
    const call = calls.get(roomId);
    if (!call) return [];
    return [...call.people.values()]
      .filter((person) => person.userId === viewerId || !blockedEitherWay(viewerId, person.userId))
      .map(({ userId, camera, device, share, recording }) => ({ userId, camera, device, share: Boolean(share), recording: Boolean(recording) }));
  }

  const shown = (roomId, viewerId) => {
    const list = people(roomId, viewerId), stage = calls.get(roomId)?.stage;
    // What fills the screen for everyone.
    return { people: list, stage: stage && list.some((person) => person.userId === stage.userId) ? stage : null };
  };

  /** Each part: the length of its description, the description as JSON, the length of its data, the data. */
  function pack(chunks) {
    return Buffer.concat(chunks.flatMap(({ seq, userId, kind, data }) => {
      const head = Buffer.from(JSON.stringify({ seq, userId, kind }));
      const sizes = [Buffer.alloc(4), Buffer.alloc(4)];
      sizes[0].writeUInt32BE(head.length);
      sizes[1].writeUInt32BE(data.length);
      return [sizes[0], head, sizes[1], data];
    }));
  }

  async function handle({ req, res, method, path, url, user }) {
    const match = path.match(/^\/v1\/rooms\/([^/]+)\/call(?:\/(join|state|leave|chunk|chunks))?$/);
    if (!match) return false;
    const [, roomId, what] = match;
    if (!requireMember(res, roomId, user.id)) return true;
    endSilent();

    if (method === "GET" && !what) {
      send(res, 200, shown(roomId, user.id));
      return true;
    }
    if (method === "POST" && what === "join") {
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      const body = await readJson(req);
      const there = [...calls.get(roomId)?.people.values() || []].filter((person) => !person.away);
      const isNew = there.every((person) => person.userId !== user.id);
      const starts = there.every((person) => blockedEitherWay(user.id, person.userId));
      callIn(roomId).people.set(user.id, {
        userId: user.id, camera: body.camera !== false, device: String(body.device || "").slice(0, 64) || null, joinedAt: now(), seenAt: now(),
      });
      if (isNew) appendEvent(roomId, user.id, "call.joined", { starts: starts || undefined });
      send(res, 200, shown(roomId, user.id));
      return true;
    }
    if (method === "POST" && what === "leave") {
      removePerson(roomId, user.id);
      send(res, 200, shown(roomId, user.id));
      return true;
    }

    const call = calls.get(roomId);
    const me = call?.people.get(user.id);
    if (!me) {
      sendError(res, 409, "not_in_call", "Join the live video first.");
      return true;
    }
    if (what?.startsWith("chunk")) Object.assign(me, { seenAt: now(), away: false });
    if (method === "POST" && what === "state") {
      const body = await readJson(req);
      if (body.camera != null) me.camera = Boolean(body.camera);
      if (body.recording != null) me.recording = Boolean(body.recording);
      if (body.share != null) {
        me.share = Boolean(body.share);
        // Showing something puts it on the screen of everyone, as in a meeting.
        if (me.share) call.stage = { userId: user.id, kind: "share" };
        else if (call.stage?.userId === user.id && call.stage.kind === "share") call.stage = null;
      }
      if (body.stage !== undefined) {
        const person = call.people.get(body.stage?.userId);
        call.stage = person && PICTURES.includes(body.stage.kind) && (person.userId === user.id || !blockedEitherWay(user.id, person.userId)) ? { userId: person.userId, kind: body.stage.kind } : null;
      }
      const sends = { video: me.camera, share: me.share };
      call.video = call.video.filter((chunk) => chunk.userId !== user.id || sends[chunk.kind]);
      appendEvent(roomId, user.id, "call.state", { camera: me.camera, share: Boolean(me.share), recording: Boolean(me.recording) });
      send(res, 200, shown(roomId, user.id));
      return true;
    }

    if (method === "POST" && what === "chunk") {
      const kind = url.searchParams.get("kind");
      if (![...PICTURES, "draw", "clear", "view", "still"].includes(kind)) {
        sendError(res, 400, "invalid_chunk", "Unknown kind of data.");
        return true;
      }
      const data = await readBody(req, PICTURES.includes(kind) || kind === "still" ? config.videoChunkMaxBytes : 64_000);
      const chunk = { seq: call.nextSeq++, userId: user.id, kind, data, at: now() };
      if (kind === "view" || kind === "still") {
        // Only the latest counts: how close everyone looks, and the picture that is held still. An empty one goes on.
        call[kind] = chunk;
      } else if (PICTURES.includes(kind)) {
        chunk.isKey = hasKey(data);
        if (chunk.isKey) call.wantsKey.delete(`${user.id}:${kind}`);
        call.video.push(chunk);
        dropOld(call);
      } else {
        call.drawn = kind === "clear" ? [chunk] : [...call.drawn.slice(-MOST_DRAWINGS), chunk];
      }
      for (const wake of [...call.waiters]) wake();
      if (PICTURES.includes(kind)) await waitForOthers(call, user.id);
      // Asks the sender for a complete picture, when someone just joined or missed a part.
      const key = PICTURES.includes(kind) && call.wantsKey.delete(`${user.id}:${kind}`);
      if (key) call.askedAt.set(`${user.id}:${kind}`, now());
      send(res, 201, { seq: chunk.seq, key });
      return true;
    }

    if (method === "GET" && what === "chunks") {
      const after = Number(url.searchParams.get("after") || 0);
      me.answeredAt = null;
      const sources = () => [...call.people.keys()].filter((id) => id !== user.id).flatMap((id) => PICTURES.map((picture) => `${id}:${picture}`));
      const asksForKey = after === 0 || url.searchParams.get("key") === "1";
      const askForKeys = () => {
        dropOld(call);
        for (const source of sources()) if (asksForKey || call.leftOut.get(source) > after) askForKey(call, source, after);
      };
      askForKeys();
      const fresh = () => !call.people.has(user.id) ? [] : [...call.drawn, call.view, call.still, ...sources().flatMap((source) => picturesOf(call, source, after))]
        .filter((chunk) => chunk && chunk.seq > after
          // Your own lines come back only when you return to the call.
          && (chunk.userId !== user.id || after === 0)
          && (chunk.userId === user.id || !blockedEitherWay(user.id, chunk.userId)))
        .sort((a, b) => a.seq - b.seq);
      const waitMs = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), config.pollTimeoutMs);
      if (waitMs > 0 && fresh().length === 0) {
        await new Promise((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            call.waiters.delete(wake);
            res.off("close", finish);
            resolve();
          };
          const wake = () => { askForKeys(); if (fresh().length > 0 || !call.people.has(user.id)) finish(); };
          const timer = setTimeout(finish, waitMs);
          call.waiters.add(wake);
          res.on("close", finish);
        });
        if (res.destroyed) return true;
      }
      res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
      dropOld(call);
      const parts = fresh();
      res.end(pack(parts));
      if (parts.some((chunk) => PICTURES.includes(chunk.kind))) me.answeredAt = now();
      return true;
    }
    return false;
  }

  /** Ends the call for a device whose app is no longer open, or is open in the room `except`. */
  function endFor(userId, device, except = null) {
    for (const [roomId, call] of [...calls]) if (roomId !== except && call.people.get(userId)?.device === device) removePerson(roomId, userId);
  }

  /** The connection of a device broke off. The person stays in the call, but does not keep a new one from ringing. */
  function awayFor(userId, device) {
    for (const call of calls.values()) if (call.people.get(userId)?.device === device) call.people.get(userId).away = true;
  }

  const has = (roomId, userId) => Boolean(calls.get(roomId)?.people.has(userId));
  return { handle, endFor, awayFor, endSilent, has, remove: removePerson };
}
