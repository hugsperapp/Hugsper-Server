import { createServer } from "node:http";
import { forgetStrangers, hasPlaceFor, haveMet, sharedRoom } from "./apart.js";
import { config } from "./config.js";
import { openDatabase } from "./db.js";
import { bearer, readJson, send, sendError } from "./http.js";
import { createHub } from "./hub.js";
import { id, inviteCode, token } from "./ids.js";
import { createRateLimiter } from "./rateLimit.js";
import { createAppleGrants, verifyAppleIdentityToken } from "./appleAuth.js";
import { createBody } from "./body.js";
import { createCalls } from "./calls.js";
import { createCare } from "./care.js";
import { canvasesOf, createDrawings, forgetLines } from "./drawings.js";
import { awayFromLive, createFeatureState, endLiveFor, endSilentLive, grantedMetrics, handleFeatures, partFrom } from "./features.js";
import { createAlerts } from "./alerts.js";
import { createNews } from "./news.js";
import { createMedia } from "./media.js";
import { createNearness } from "./nearness.js";
import { createRecording } from "./recording.js";
import { createWorkouts } from "./workouts.js";
import { createNotes } from "./notes.js";
import { createOnce } from "./once.js";
import { createReceipts } from "./receipts.js";
import { runRetention } from "./retention.js";
import { forgetEmptyRooms, forgetEventsOfGone, forgetFiles } from "./forget.js";
import { createPalettes } from "./palette.js";
import { createOutside } from "./outside.js";
import { createStickers } from "./stickers.js";
import { createStickies } from "./stickies.js";
import { createSubscriptions } from "./subscriptions.js";
import { createThread } from "./thread.js";
import { createShared } from "./shared.js";
import { createTunes } from "./tunes.js";
import { welcome } from "./welcome.js";
import { appName } from "./names.js";
import { createAppleKey, createPushSender } from "./apns.js";
import { clientAddress, hasServerKey, homeAddress, isOpenToApple, isRemote, loadServerKey } from "./access.js";

function now() {
  return Date.now();
}

function publicUser(row) {
  return {
    id: row.id,
    displayName: row.display_name,
    availability: row.availability,
  };
}

/** `reach` says how clients find this server: its key and its home and public addresses. */
export function createApp({ dataDir, reach = {}, testAccounts = config.testAccounts, subscriptions: sold = {} } = {}) {
  const resolvedDataDir = dataDir || config.dataDir;
  const db = openDatabase(resolvedDataDir);
  runRetention(db, resolvedDataDir);
  forgetStrangers(db);
  const hub = createHub();
  const allow = createRateLimiter();
  const featureState = createFeatureState();
  const repeated = createOnce();
  const appleKey = createAppleKey(resolvedDataDir);
  const push = createPushSender({ db, now, appleKey });
  const appleGrants = createAppleGrants({ db, appleKey });
  const alerts = createAlerts({ dataDir: resolvedDataDir });
  const tellNews = createNews({ db, now, alerts });
  const notifyTypes = new Set(["reaction", "attention", "haptic", "tap", "message", "voice", "touch", "stroke.begin", "live.joined", "care.alert", "note.created", "near.left", "near.arrived", "media.added", "call.joined", "palette.sent", "workout.done"]);
  // Sent to whoever is connected, and never stored.
  const passingTypes = new Set(["presence", "health", "receipt", "nearness", "recording"]);
  // These repeat quickly, so one notification covers a while.
  const notifyGapMs = { touch: 60_000, "stroke.begin": 5 * 60_000, "live.joined": 60_000, "call.joined": 60_000 };
  /** What the widgets show. A feeling is worth telling them at once, the rest can wait a few minutes. */
  const widgetsSoon = new Set(["reaction", "attention", "haptic", "message", "message.removed", "near.left", "near.arrived"]);
  const widgetsCalm = new Set(["note.created", "note.changed", "reminder.updated"]);
  const lastNotified = new Map();
  // Which page each device is on. In memory, like subscribers: it is only true right now.
  const whereabouts = new Map();
  const lastPresence = new Map();

  /** A request from outside without the server key. */
  const isGuest = (req) => testAccounts && (reach.isPublic || isRemote(req)) && !hasServerKey(req, reach.key);

  function userByToken(accessToken) {
    if (!accessToken) return null;
    const session = db.prepare("SELECT * FROM sessions WHERE access_token = ?").get(accessToken);
    if (!session || session.access_expires_at < now()) return null;
    return db.prepare("SELECT * FROM users WHERE id = ?").get(session.user_id) || null;
  }

  function requireUser(req, res) {
    const user = userByToken(bearer(req));
    if (!user) {
      sendError(res, 401, "unauthorized", "Sign in required.");
      return null;
    }
    return user;
  }

  function issueSession(userId) {
    const accessToken = token();
    const refreshToken = token();
    db.prepare(`
      INSERT INTO sessions (access_token, refresh_token, user_id, access_expires_at, refresh_expires_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      accessToken,
      refreshToken,
      userId,
      now() + config.accessTtlSec * 1000,
      now() + config.refreshTtlSec * 1000,
    );
    return { accessToken, refreshToken, expiresIn: config.accessTtlSec };
  }

  /** Who Apple says this is, or an answer that says why not. */
  async function appleIdentity(res, { identityToken, nonce }) {
    if (!identityToken) {
      sendError(res, 400, "identity_token_required", "Sign in with Apple requires an identity token.");
      return null;
    }
    try { return await verifyAppleIdentityToken(identityToken, config.appleAudiences, nonce); } catch (error) {
      sendError(res, 401, "invalid_apple_token", error.message || "Apple identity token was rejected.");
      return null;
    }
  }

  function membership(roomId, userId) {
    return db.prepare("SELECT * FROM memberships WHERE room_id = ? AND user_id = ?").get(roomId, userId);
  }

  function requireMember(res, roomId, userId) {
    const row = membership(roomId, userId);
    if (!row) {
      sendError(res, 403, "not_a_member", "You are not in this room.");
      return null;
    }
    return row;
  }

  function blockedEitherWay(a, b) {
    return Boolean(
      db.prepare(`
        SELECT 1 FROM blocks
        WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)
      `).get(a, b, b, a),
    );
  }

  function canSendToRoom(roomId, userId) {
    const others = roomMembers(roomId).filter((member) => member.id !== userId);
    if (others.length === 0) return true;
    return others.some((member) => !blockedEitherWay(userId, member.id));
  }

  /** The listener chose not to hear this person's live voice. Everything else still arrives. */
  function voiceMuted(listenerId, speakerId) {
    return Boolean(db.prepare("SELECT 1 FROM voice_mutes WHERE user_id = ? AND muted_id = ?").get(listenerId, speakerId));
  }

  function visibleTo(viewerId, actorId) {
    return actorId === viewerId || !blockedEitherWay(viewerId, actorId);
  }

  /** For open connections. Someone who left a minute ago can still have one, and hears only that they are out. */
  function canSee(viewerId, event) {
    if (!membership(event.roomId, viewerId)) return event.type === "member.left" && event.payload?.userId === viewerId;
    return isFor(viewerId, event);
  }

  /** Some events are meant for one person in the room. */
  function isFor(viewerId, event) {
    return visibleTo(viewerId, event.actorId) && (!event.payload?.to || event.payload.to === viewerId);
  }

  function roomMembers(roomId) {
    return db.prepare(`
      SELECT users.*, memberships.role FROM memberships
      JOIN users ON users.id = memberships.user_id
      WHERE memberships.room_id = ?
      ORDER BY memberships.joined_at
    `).all(roomId);
  }

  /** With `roomId`, only what the person does in that room. Whoever is with someone else is simply not here. */
  function presenceFor(userId, viewerId = userId, roomId = null) {
    const row = db.prepare("SELECT * FROM presence WHERE user_id = ?").get(userId);
    if (!row) {
      return { state: "offline", availability: "available", lastSeenAt: null, stale: true };
    }
    if (viewerId !== userId && row.availability === "hidden") {
      return { state: "offline", availability: "hidden", lastSeenAt: null, stale: true, appState: "inactive" };
    }
    const seenHere = roomId && membership(roomId, userId)?.seen_at;
    const lastSeenAt = !roomId || (!seenHere && (!row.room_id || row.room_id === roomId)) ? row.last_seen_at : seenHere || null;
    const isElsewhere = Boolean(roomId && currentPlace(userId) && !currentPlace(userId, roomId));
    const ageSec = lastSeenAt ? (now() - lastSeenAt) / 1000 : Infinity;
    const online = ageSec <= config.presenceTimeoutSec && row.app_state === "active" && !isElsewhere;
    return {
      state: online ? "online" : ageSec <= 15 * 60 ? "recent" : "offline",
      availability: row.availability,
      lastSeenAt,
      stale: !online,
      appState: isElsewhere ? "inactive" : row.app_state,
      focused: Boolean(row.focused_at) && now() - row.focused_at < config.focusMaxMs,
      page: online ? currentPlace(userId, roomId)?.page ?? null : null,
    };
  }

  /** The active device that changed page most recently, in one room or in any. */
  function currentPlace(userId, roomId = null) {
    let best = null;
    for (const place of whereabouts.get(userId)?.values() || []) {
      if (roomId && place.room && place.room !== roomId) continue;
      if (!place.active || now() - place.at > config.presenceTimeoutSec * 1000) continue;
      if (!best || place.changedAt > best.changedAt) best = place;
    }
    return best;
  }

  /** Whether nothing has come from the device of someone in live voice or video for too long. */
  function isSilent({ userId, device, seenAt }) {
    return Boolean(device) && now() - Math.max(seenAt, whereabouts.get(userId)?.get(device)?.at || 0) > config.liveGraceMs;
  }

  /** Tells the person's rooms at once when they arrive, leave, or change page. Not stored. */
  function publishPresence(userId) {
    const told = lastPresence.get(userId) || new Map();
    lastPresence.set(userId, told);
    const rooms = db.prepare(`
      SELECT rooms.id, rooms.revision FROM memberships JOIN rooms ON rooms.id = memberships.room_id
      WHERE memberships.user_id = ?
    `).all(userId);
    for (const room of rooms) {
      const presence = presenceFor(userId, null, room.id);
      const summary = `${presence.state}|${presence.availability}|${presence.page}|${presence.focused}`;
      if (told.get(room.id) === summary) continue;
      told.set(room.id, summary);
      hub.publish(room.id, {
        revision: room.revision, roomId: room.id, actorId: userId, type: "presence", payload: presence, createdAt: now(),
      });
    }
  }

  // Open streams and polls per device. When the last one ends and none follows, the app was closed.
  const links = new Map();

  // A device that polls is not there for a moment between two requests. It gets the words about a recording that fell into it.
  const words = [], wordsHeard = new Map();
  let wordCount = 0;
  function noteWord(event) {
    words.push({ number: ++wordCount, at: now(), event });
    while (words.length > 500 || words[0].at < now() - 5_000) words.shift();
  }
  /** From here on, this device knows all words of this room. */
  function noteHeard(roomId, userId, device) {
    // Older than the longest poll and the words that are kept, so nobody needs it any more.
    if (wordsHeard.size > 1_000) for (const [key, { at }] of wordsHeard) if (at < now() - config.pollTimeoutMs - 10_000) wordsHeard.delete(key);
    if (device) wordsHeard.set(`${roomId}:${userId}:${device}`, { number: wordCount, at: now() });
  }
  function missedWords(roomId, userId, device) {
    const heard = wordsHeard.get(`${roomId}:${userId}:${device}`)?.number ?? wordCount;
    return words.filter((word) => word.number > heard && word.at >= now() - 5_000 && word.event.roomId === roomId && canSee(userId, word.event)).map((word) => word.event);
  }

  function noteLink(res, userId, device) {
    if (!device) return;
    const key = `${userId}:${device}`;
    const link = links.get(key) || { count: 0, timer: null };
    links.set(key, link);
    link.count += 1;
    clearTimeout(link.timer);
    res.on("close", () => {
      link.count -= 1;
      if (link.count > 0) return;
      const endedAt = now();
      // An answered poll is followed by the next one, which may take a moment on a slow connection.
      link.timer = setTimeout(() => {
        links.delete(key);
        const place = whereabouts.get(userId)?.get(device);
        if (place?.active && place.at <= endedAt) deviceGone(userId, device, place);
      }, res.writableFinished ? config.repollGraceMs : config.goneAfterMs);
      link.timer.unref();
    });
  }

  function deviceGone(userId, device, place) {
    place.active = false;
    // The connection may come back in a moment, so a conversation ends only after `liveGraceMs`.
    awayFromLive(featureState, userId, device);
    calls.awayFor(userId, device);
    if (!currentPlace(userId)) db.prepare("UPDATE presence SET app_state = 'inactive' WHERE user_id = ?").run(userId);
    publishPresence(userId);
  }

  // Someone who just stops answering is announced too, not only noticed on the next look.
  const sweep = setInterval(() => {
    for (const [userId, told] of lastPresence) if ([...told.values()].some((summary) => summary.startsWith("online"))) publishPresence(userId);
    endSilentLive(featureState, isSilent, appendEvent);
    calls.endSilent();
  }, 5_000);
  sweep.unref();
  const nearSweep = setInterval(() => nearness.sweep(), 30_000);
  nearSweep.unref();

  function watchHandoffStatus(userId) {
    const unused = db.prepare(`
      SELECT code, expires_at FROM watch_handoffs
      WHERE user_id = ? AND used_at IS NULL AND expires_at > ?
      ORDER BY expires_at DESC
    `).get(userId, now());
    if (unused) {
      return { code: unused.code, expiresAt: unused.expires_at, claimed: false };
    }
    const latest = db.prepare(`
      SELECT used_at FROM watch_handoffs
      WHERE user_id = ?
      ORDER BY expires_at DESC
    `).get(userId);
    return { code: null, expiresAt: null, claimed: Boolean(latest?.used_at) };
  }

  function roomSnapshot(roomId, viewerId) {
    const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(roomId);
    const members = roomMembers(roomId).map((member) => {
      const blocked = member.id !== viewerId && blockedEitherWay(viewerId, member.id);
      return {
        ...publicUser(member),
        presence: blocked
          ? { state: "offline", availability: "hidden", lastSeenAt: null, stale: true, appState: "inactive" }
          : presenceFor(member.id, viewerId, roomId),
        isSelf: member.id === viewerId,
        blocked,
        voiceMuted: voiceMuted(viewerId, member.id),
        nearness: member.id === viewerId ? undefined : nearness.view(viewerId, member.id),
        role: member.role,
      };
    });
    return {
      id: room.id,
      name: room.name,
      revision: room.revision,
      // Someone who left can come back here, but nobody new can come in.
      closed: members.length < config.roomCap && !hasPlaceFor(db, roomId, null, config.roomCap),
      members,
      latest: latestFeeling(roomId, viewerId),
      recent: recentFeelings(roomId, viewerId),
    };
  }

  function mapEvent(row) {
    return {
      revision: row.revision,
      roomId: row.room_id,
      actorId: row.actor_id,
      type: row.type,
      payload: JSON.parse(row.payload),
      createdAt: row.created_at,
    };
  }

  function latestFeeling(roomId, viewerId) {
    const rows = db.prepare(`
      SELECT * FROM events
      WHERE room_id = ? AND type IN ('reaction', 'attention', 'haptic', 'message')
      ORDER BY revision DESC
      LIMIT 40
    `).all(roomId);
    const row = rows.find((event) => visibleTo(viewerId, event.actor_id));
    return row ? mapEvent(row) : null;
  }

  function recentFeelings(roomId, viewerId) {
    return db.prepare(`
      SELECT * FROM events
      WHERE room_id = ? AND type IN ('reaction', 'attention', 'haptic', 'message')
      ORDER BY revision DESC
      LIMIT 40
    `).all(roomId)
      .filter((event) => visibleTo(viewerId, event.actor_id))
      .slice(0, 5)
      .map(mapEvent);
  }

  function appendEvent(roomId, actorId, type, payload, note = null) {
    const createdAt = now();
    const result = db.prepare(`
      INSERT INTO events (room_id, actor_id, type, payload, created_at, note)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(roomId, actorId, type, db.seal(JSON.stringify(payload)), createdAt, note);
    const revision = Number(result.lastInsertRowid);
    db.prepare("UPDATE rooms SET revision = ? WHERE id = ?").run(revision, roomId);
    const event = { revision, roomId, actorId, type, payload, createdAt };
    hub.publish(roomId, event);
    // The first one in live voice or video can ring. Coming back a moment later does not ring again.
    const rings = payload.starts && !payload.video && isTime(`ring:${roomId}:${actorId}:${type}`, 15_000) ? { "live.joined": "live", "call.joined": "video" }[type] : null;
    const tells = notifyTypes.has(type) && shouldNotify(roomId, actorId, type, payload);
    if (tells || rings) {
      const actor = db.prepare("SELECT display_name FROM users WHERE id = ?").get(actorId);
      const name = actor?.display_name || "Someone";
      // Apple's rules allow no health values in a push. The device asks this server for them before it shows it.
      const { title, body } = type === "care.alert" ? { title: "Care", body: `A care alert about ${name}.` } : { title: "Hugsper", body: notificationBody(type, payload, name) };
      const urgent = type === "attention" || (type === "care.alert" && payload.kind !== "steps");
      for (const member of roomMembers(roomId)) {
        if (member.id === actorId || !canSee(member.id, event)) continue;
        if (type === "live.joined" && (voiceMuted(member.id, actorId) || payload.video)) continue;
        // Someone with the app open already sees these as they happen.
        if (notifyGapMs[type] && currentPlace(member.id, roomId)) continue;
        const notice = { title, body, page: notificationPage(type, payload), urgent, room: roomId, revision, type };
        if (rings) void push.ring(member.id, { room: roomId, from: actorId, name, kind: rings }).then((without) => tells && push.notify(member.id, { ...notice, without }));
        else void push.notify(member.id, notice);
        if (tells && !currentPlace(member.id, roomId) && !push.reaches(member.id)) tellNews(member.id, type, payload, actorId);
      }
    }
    // A notification that is still shown may hold what was just deleted. The app takes it away when it is woken.
    if (payload.removed) for (const member of roomMembers(roomId)) if (member.id !== actorId && canSee(member.id, event)) push.wakeApps(member.id);
    if (widgetsSoon.has(type) || widgetsCalm.has(type)) {
      for (const member of roomMembers(roomId)) {
        if (!canSee(member.id, event)) continue;
        push.refresh(member.id, { soon: widgetsSoon.has(type) && member.id !== actorId });
        // Reminders ring from the phone itself, so a closed app has to hear about a new one.
        if (type === "reminder.updated" && member.id !== actorId) push.wakeApps(member.id);
      }
    }
    return event;
  }

  function shouldNotify(roomId, actorId, type, payload) {
    if (type === "touch" && payload.phase !== "begin") return false;
    const gap = notifyGapMs[type];
    if (!gap) return true;
    return isTime(`${roomId}:${actorId}:${type}`, gap);
  }

  function isTime(key, gap) {
    if (now() - (lastNotified.get(key) || 0) < gap) return false;
    lastNotified.set(key, now());
    return true;
  }

  /** The page a tapped notification opens. */
  function notificationPage(type, payload) {
    if (type === "voice" || type === "live.joined") return "talk";
    if (type === "media.added" || type === "call.joined") return "media";
    if (type === "care.alert") return "care";
    if (type === "note.created") return "notes";
    if (type === "stroke.begin" || (type === "touch" && payload.gesture !== "beat")) return "draw";
    return "us";
  }

  function notificationBody(type, payload, name) {
    if (type === "reaction") return `${name} sent a feeling.`;
    if (type === "attention") return `${name} is asking for you.`;
    if (type === "message") return `${name} sent you a message.`;
    if (type === "haptic") return `${name} sent a touch.`;
    if (type === "tap") return `${name} tapped you softly.`;
    if (type === "touch") return payload.gesture === "beat" ? `${name} is sharing a heartbeat.` : `${name} is touching the canvas.`;
    if (type === "stroke.begin") return `${name} is drawing for you.`;
    if (type === "live.joined") return `${name} is talking live.`;
    if (type === "voice") return `${name} sent a voice message.`;
    if (type === "note.created") return `${name} left a note for you.`;
    if (type === "near.left") return `${name} is leaving.`;
    if (type === "near.arrived") return `${name} is nearby.`;
    if (type === "media.added" && payload.video) return `${name} sent a video.`;
    if (type === "media.added") return payload.picture ? `${name} sent a picture.` : `${name} wrote to you.`;
    if (type === "call.joined") return `${name} is on live video.`;
    // Which kind and how far is a reading, and does not pass through Apple.
    if (type === "workout.done") return `${name} finished a workout.`;
    if (type === "palette.sent") return `${name} sent you their colors.`;
    return `${name} sent something.`;
  }

  /** The next news for this person, at most 200. Empty only when nothing is left, however much is not meant for them. */
  function eventsAfter(roomId, after, viewerId) {
    const next = db.prepare("SELECT * FROM events WHERE room_id = ? AND revision > ? ORDER BY revision ASC LIMIT 200");
    for (;;) {
      const rows = next.all(roomId, after), events = rows.map(mapEvent).filter((event) => isFor(viewerId, event));
      if (events.length || rows.length < 200) return events;
      after = rows.at(-1).revision;
    }
  }

  /** Tells one person that something they may be looking at has changed. */
  function publishTo(roomId, actorId, to, type) {
    const room = db.prepare("SELECT revision FROM rooms WHERE id = ?").get(roomId);
    hub.publish(roomId, { revision: room.revision, roomId, actorId, type, payload: { to }, createdAt: now() });
    if (type === "nearness") push.refresh(to);
  }

  const shared = { db, now, requireMember, canSendToRoom, blockedEitherWay, appendEvent };
  const notes = createNotes(shared);
  const stickies = createStickies({ ...shared, allow, roomMembers });
  const drawings = createDrawings({ ...shared, stickies });
  const thread = createThread({ ...shared, stickies });
  const allShared = createShared({ ...shared, dataDir: resolvedDataDir });
  const tunes = createTunes({ ...shared, dataDir: resolvedDataDir, allow });
  const workouts = createWorkouts({ ...shared, allow, sharedRoom: (a, b) => sharedRoom(db, a, b) });
  const stickers = createStickers({ ...shared, workoutKind: workouts.kindOf, dataDir: resolvedDataDir, allow, sharedRoom: (a, b, roomId) => sharedRoom(db, a, b, roomId) });
  const receipts = createReceipts({ ...shared, publishTo });
  const nearness = createNearness({ ...shared, publishTo, allow, sharedRoom: (a, b) => sharedRoom(db, a, b) });
  const recording = createRecording({ ...shared, dataDir: resolvedDataDir, allow, dropUpload: (roomId, uploadId) => media.dropUpload(roomId, uploadId), publish(roomId, actorId, type, payload) {
    const room = db.prepare("SELECT revision FROM rooms WHERE id = ?").get(roomId);
    const event = { revision: room.revision, roomId, actorId, type, payload, createdAt: now() };
    noteWord(event);
    hub.publish(roomId, event);
  } });
  const media = createMedia({ ...shared, dataDir: resolvedDataDir, allow, isDiscarded: recording.isDiscarded, discard: recording.discard });
  const calls = createCalls({ ...shared, isSilent });
  const outside = createOutside({ db, allow, alerts });
  const palettes = createPalettes(shared);
  const subscriptions = createSubscriptions({ db, now, allow, ...config.subscriptions, ...sold });
  const bodyLog = createBody({
    db, now, blockedEitherWay, publishTo,
    grantedMetrics: (ownerId, partnerId) => grantedMetrics(db, ownerId, partnerId),
    sharedRoom: (a, b) => sharedRoom(db, a, b),
  });
  const care = createCare({
    db, now, blockedEitherWay, appendEvent,
    grantedMetrics: (ownerId, partnerId) => grantedMetrics(db, ownerId, partnerId),
    sharedRoom: (a, b) => sharedRoom(db, a, b),
  });

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const path = url.pathname;
    const method = req.method || "GET";

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "authorization, content-type, x-hugsper-key, x-hugsper-once, x-soulbeat-key, x-soulbeat-once",
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      });
      res.end();
      return;
    }

    res.setHeader("access-control-allow-origin", "*");

    try {
      if (method === "GET" && path === "/") return welcome(req, res, process.env.PUBLIC_URL, appName(resolvedDataDir));
      if (method === "GET" && path === "/health") {
        send(res, 200, { ok: true, service: appName(resolvedDataDir), time: now(), signIn: testAccounts && !isGuest(req) ? ["apple", "name"] : ["apple"] });
        return;
      }

      // Apple has no key and no session. Its signature is checked instead.
      if (await subscriptions.hear({ req, res, method, path, address: clientAddress(req) })) return;

      // Anyone can make an account with only a name, so strangers on the internet must not get this far.
      // A server without such accounts is open: there, Apple says who somebody is.
      // With a public address, a proxy that forgets its headers must not make strangers look like home.
      // With `openToApple`, people without the key can come in too, but only with an account that Apple vouches for.
      if (isGuest(req) && (!reach.openToApple || path === "/v1/auth/dev")) {
        if (!allow(`key:${clientAddress(req)}`, { windowMs: 60_000, max: 30 })) {
          sendError(res, 429, "rate_limited", "Too many attempts. Try again shortly.");
          return;
        }
        if (reach.openToApple) sendError(res, 403, "test_accounts_off", "Sign in with Apple on this server.");
        else sendError(res, 403, "server_key_required", "Open the connect link from the Hugsper server on this device.");
        return;
      }

      if (await repeated(req, res)) return;

      if (method === "GET" && path === "/v1/spike/echo") {
        send(res, 200, { ok: true, echoedAt: now(), path: "https-get" });
        return;
      }

      if (method === "POST" && path === "/v1/spike/echo") {
        const body = await readJson(req);
        send(res, 200, { ok: true, echoedAt: now(), path: "https-post", body });
        return;
      }

      if (method === "POST" && path.startsWith("/v1/auth/") && (!testAccounts || isGuest(req)) && !allow(`sign-in:${clientAddress(req)}`, config.signInRateLimit)) {
        sendError(res, 429, "rate_limited", "Too many attempts. Try again shortly.");
        return;
      }

      if (method === "POST" && path === "/v1/auth/dev") {
        if (!testAccounts) {
          sendError(res, 403, "test_accounts_off", "Sign in with Apple on this server.");
          return;
        }
        const body = await readJson(req);
        const displayName = String(body.displayName || "Watch User").trim().slice(0, 40) || "Watch User";
        const userId = id();
        db.prepare(`
          INSERT INTO users (id, apple_sub, display_name, availability, created_at)
          VALUES (?, NULL, ?, 'available', ?)
        `).run(userId, displayName, now());
        const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
        send(res, 201, { user: publicUser(user), session: issueSession(userId) });
        return;
      }

      if (method === "POST" && path === "/v1/auth/apple") {
        const body = await readJson(req);
        const apple = await appleIdentity(res, body);
        if (!apple) return;
        const appleSub = apple.sub;
        let user = db.prepare("SELECT * FROM users WHERE apple_sub = ?").get(appleSub);
        if (!user) {
          const userId = id();
          const displayName = String(body.displayName || "Apple User").trim().slice(0, 40) || "Apple User";
          db.prepare(`
            INSERT INTO users (id, apple_sub, display_name, availability, created_at)
            VALUES (?, ?, ?, 'available', ?)
          `).run(userId, appleSub, displayName, now());
          user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
        }
        void appleGrants.keep(user.id, apple.aud, body.authorizationCode);
        send(res, 200, { user: publicUser(user), session: issueSession(user.id) });
        return;
      }

      if (method === "POST" && path === "/v1/auth/refresh") {
        const body = await readJson(req);
        const session = db.prepare("SELECT * FROM sessions WHERE refresh_token = ?").get(String(body.refreshToken || ""));
        if (!session || session.refresh_expires_at < now()) {
          sendError(res, 401, "invalid_refresh", "Refresh token is invalid.");
          return;
        }
        db.prepare("DELETE FROM sessions WHERE refresh_token = ?").run(session.refresh_token);
        send(res, 200, { session: issueSession(session.user_id) });
        return;
      }

      if (method === "POST" && path === "/v1/auth/signout") {
        const access = bearer(req);
        const session = access ? db.prepare("SELECT * FROM sessions WHERE access_token = ?").get(access) : null;
        if (session) {
          db.prepare("DELETE FROM sessions WHERE user_id = ?").run(session.user_id);
          // The next person on this phone must not see news that were meant for this one.
          db.prepare("DELETE FROM devices WHERE user_id = ?").run(session.user_id);
        }
        send(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && path === "/v1/auth/watch-handoff/claim") {
        const ip = clientAddress(req);
        if (!allow(`handoff:${ip}`, { windowMs: 60_000, max: 8 })) {
          sendError(res, 429, "rate_limited", "Too many watch sign-in attempts. Try again shortly.");
          return;
        }
        const body = await readJson(req);
        const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        const handoff = code ? db.prepare("SELECT * FROM watch_handoffs WHERE code = ?").get(code) : null;
        if (!handoff || handoff.used_at || handoff.expires_at < now()) {
          sendError(res, 404, "handoff_invalid", "That watch code is invalid or expired.");
          return;
        }
        const claimed = db.prepare("SELECT * FROM users WHERE id = ?").get(handoff.user_id);
        if (!claimed) {
          sendError(res, 404, "handoff_invalid", "That watch code is invalid or expired.");
          return;
        }
        db.prepare("UPDATE watch_handoffs SET used_at = ? WHERE code = ?").run(now(), code);
        send(res, 200, { user: publicUser(claimed), session: issueSession(claimed.id) });
        return;
      }

      const user = requireUser(req, res);
      if (!user) return;
      // Only an account that Apple vouches for gets in from outside without the key, also when it was made at home.
      if (isGuest(req) && !user.apple_sub) {
        sendError(res, 403, "server_key_required", "Open the connect link from the Hugsper server on this device.");
        return;
      }

      if (await subscriptions.handle({ req, res, method, path, user })) return;
      if (subscriptions.refuses({ method, path, user })) {
        sendError(res, 402, "subscription_required", "This needs a subscription. What is already there can still be read, exported, and deleted.");
        return;
      }

      if (method === "GET" && path === "/v1/server") {
        // The key and the address at home are only for those who have the key already, or are at home.
        const isTrusted = hasServerKey(req, reach.key) || !(reach.isPublic || isRemote(req));
        send(res, 200, { home: (isTrusted && reach.home?.()) || null, away: reach.away || null, key: (isTrusted && reach.key) || null });
        return;
      }

      if (method === "POST" && path === "/v1/auth/companion") {
        send(res, 201, { user: publicUser(user), session: issueSession(user.id) });
        return;
      }

      if (method === "GET" && path === "/v1/auth/watch-handoff") {
        send(res, 200, watchHandoffStatus(user.id));
        return;
      }

      if (method === "POST" && path === "/v1/auth/watch-handoff") {
        const body = await readJson(req);
        const replace = body?.replace === true;
        if (!replace) {
          const current = watchHandoffStatus(user.id);
          if (current.code) {
            send(res, 200, current);
            return;
          }
        } else {
          db.prepare("DELETE FROM watch_handoffs WHERE user_id = ? AND used_at IS NULL").run(user.id);
        }
        const code = inviteCode();
        const expiresAt = now() + 15 * 60 * 1000;
        db.prepare(`
          INSERT INTO watch_handoffs (code, user_id, expires_at, used_at)
          VALUES (?, ?, ?, NULL)
        `).run(code, user.id, expiresAt);
        send(res, 201, { code, expiresAt, claimed: false });
        return;
      }

      if (method === "GET" && path === "/v1/me") {
        send(res, 200, { user: { ...publicUser(user), apple: Boolean(user.apple_sub) } });
        return;
      }

      // An account that began with only a name gets a sign-in with Apple, and keeps everything it has.
      if (method === "POST" && path === "/v1/me/apple") {
        const body = await readJson(req);
        const apple = await appleIdentity(res, body);
        if (!apple) return;
        const owner = db.prepare("SELECT id FROM users WHERE apple_sub = ?").get(apple.sub);
        if (owner && owner.id !== user.id) {
          sendError(res, 409, "apple_in_use", "This Apple Account already belongs to another Hugsper account.");
          return;
        }
        if (user.apple_sub && user.apple_sub !== apple.sub) {
          sendError(res, 409, "apple_linked", "This account already has another Apple Account.");
          return;
        }
        db.prepare("UPDATE users SET apple_sub = ? WHERE id = ?").run(apple.sub, user.id);
        void appleGrants.keep(user.id, apple.aud, body.authorizationCode);
        send(res, 200, { user: { ...publicUser(user), apple: true } });
        return;
      }

      if (method === "PATCH" && path === "/v1/me") {
        const body = await readJson(req);
        const displayName = body.displayName ? String(body.displayName).trim().slice(0, 40) : user.display_name;
        const availability = ["available", "busy", "quiet", "hidden"].includes(body.availability)
          ? body.availability
          : user.availability;
        db.prepare("UPDATE users SET display_name = ?, availability = ? WHERE id = ?")
          .run(displayName, availability, user.id);
        send(res, 200, { user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(user.id)) });
        return;
      }

      if (method === "DELETE" && path === "/v1/me") {
        // The only step that waits comes first. After it, nothing new can arrive in between.
        await appleGrants.end(user.id);
        const roomIds = db.prepare("SELECT room_id FROM memberships WHERE user_id = ?").all(user.id).map((row) => row.room_id);
        for (const roomId of roomIds) partFrom({ db, state: featureState, calls }, roomId, user.id);
        forgetLines(db, user.id);
        stickers.forget(user.id);
        tunes.forget(user.id);
        media.forget(user.id);
        forgetFiles(db, resolvedDataDir, "sos", "user_id", user.id);
        forgetFiles(db, resolvedDataDir, "voice_clips", "author_id", user.id);
        db.prepare("UPDATE palettes SET offer = NULL, offer_by = NULL, offer_at = NULL WHERE offer_by = ?").run(user.id);
        db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
        forgetEventsOfGone(db);
        forgetEmptyRooms(db, resolvedDataDir);
        forgetStrangers(db);
        // Whoever stays learns of it at once.
        for (const roomId of roomIds) if (roomMembers(roomId).length) appendEvent(roomId, user.id, "member.left", { userId: user.id });
        send(res, 200, { ok: true });
        return;
      }

      if (path === "/v1/terms") {
        if (method === "POST") {
          const { version } = await readJson(req);
          if (version !== config.termsVersion) {
            sendError(res, 409, "old_terms", "There is a newer version of the terms. Update Hugsper first.");
            return;
          }
          db.prepare("UPDATE users SET terms_version = ?, terms_at = ? WHERE id = ?").run(version, now(), user.id);
        }
        const row = db.prepare("SELECT terms_version, terms_at FROM users WHERE id = ?").get(user.id);
        send(res, 200, { version: config.termsVersion, accepted: row.terms_version, acceptedAt: row.terms_at });
        return;
      }

      if (method === "GET" && path === "/v1/me/export") {
        const rooms = db.prepare(`
          SELECT rooms.id, rooms.name, memberships.role, memberships.joined_at
          FROM memberships
          JOIN rooms ON rooms.id = memberships.room_id
          WHERE memberships.user_id = ?
          ORDER BY memberships.joined_at
        `).all(user.id);
        send(res, 200, {
          exportedAt: now(),
          user: publicUser(user),
          rooms,
          blocks: db.prepare("SELECT blocked_id, created_at FROM blocks WHERE blocker_id = ?").all(user.id),
          reports: db.prepare("SELECT id, target_id, reason, created_at FROM reports WHERE reporter_id = ?").all(user.id),
          distanceSharedWith: db.prepare("SELECT partner_id FROM place_shares WHERE owner_id = ?").all(user.id).map((row) => row.partner_id),
          position: [db.prepare("SELECT latitude, longitude, accuracy, at FROM places WHERE user_id = ?").get(user.id)].filter(Boolean)
            .map((row) => ({ ...row, latitude: Number(row.latitude), longitude: Number(row.longitude) }))[0] ?? null,
          recordingConsents: db.prepare("SELECT room_id, allowed, version, updated_at, replaced_at FROM recording_consents WHERE user_id = ?").all(user.id),
          recordingApprovals: db.prepare("SELECT room_id, kind, allowed, screen, version, updated_at FROM recording_approvals WHERE user_id = ?").all(user.id),
          consents: db.prepare("SELECT partner_id, metric, granted, updated_at FROM health_consents WHERE owner_id = ?").all(user.id),
          summariesShared: db.prepare("SELECT partner_id, day, payload, updated_at FROM health_summaries WHERE owner_id = ?").all(user.id)
            .map((row) => ({ partnerId: row.partner_id, day: row.day, summary: JSON.parse(row.payload), updatedAt: row.updated_at })),
          summariesReceived: db.prepare("SELECT owner_id, day, payload, updated_at FROM health_summaries WHERE partner_id = ?").all(user.id)
            .map((row) => ({ ownerId: row.owner_id, day: row.day, summary: JSON.parse(row.payload), updatedAt: row.updated_at })),
          notes: db.prepare("SELECT id, title, body, created_at, archived_at FROM notes WHERE created_by = ?").all(user.id)
            .map((note) => ({ ...note, items: db.prepare("SELECT text, done_at FROM note_items WHERE note_id = ? ORDER BY position").all(note.id) })),
          media: db.prepare("SELECT id, room_id, type, text, marks, created_at FROM media WHERE author_id = ?").all(user.id),
          body: db.prepare("SELECT kind, day, value, added_by, added_at FROM body_log WHERE owner_id = ? ORDER BY day").all(user.id)
            .map((row) => ({ ...row, value: Number(row.value) })),
          drawings: db.prepare("SELECT title, canvas, kept_at FROM drawings WHERE kept_by = ?").all(user.id)
            .map((row) => ({ title: row.title, keptAt: row.kept_at, canvas: JSON.parse(row.canvas) })),
          stickyNotes: db.prepare("SELECT * FROM stickies WHERE created_by = ?").all(user.id)
            .map((note) => ({ roomId: note.room_id, paper: note.paper, createdAt: note.created_at, canvas: canvasesOf(db, note.room_id, [note], (authorId) => authorId === user.id).get(note.id) })),
          subscriptions: subscriptions.exportFor(user.id),
          devices: db.prepare("SELECT platform, updated_at FROM devices WHERE user_id = ?").all(user.id),
        });
        return;
      }

      if (method === "GET" && path === "/v1/rooms") {
        const rooms = db.prepare(`
          SELECT rooms.* FROM memberships
          JOIN rooms ON rooms.id = memberships.room_id
          WHERE memberships.user_id = ?
          ORDER BY rooms.created_at DESC
        `).all(user.id).map((room) => roomSnapshot(room.id, user.id));
        send(res, 200, { rooms });
        return;
      }

      if (method === "POST" && path === "/v1/rooms") {
        const body = await readJson(req);
        const roomId = id();
        const name = String(body.name || "Us").trim().slice(0, 40) || "Us";
        db.prepare("INSERT INTO rooms (id, name, created_at, revision) VALUES (?, ?, ?, 0)")
          .run(roomId, name, now());
        db.prepare("INSERT INTO memberships (room_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)")
          .run(roomId, user.id, now());
        subscriptions.settle(user.id, roomId);
        send(res, 201, { room: roomSnapshot(roomId, user.id) });
        return;
      }

      const roomMatch = path.match(/^\/v1\/rooms\/([^/]+)(.*)$/);
      if (roomMatch) {
        const roomId = roomMatch[1];
        const rest = roomMatch[2] || "";
        if (!requireMember(res, roomId, user.id)) return;

        if (method === "GET" && rest === "") {
          send(res, 200, { room: roomSnapshot(roomId, user.id) });
          return;
        }

        if (method === "PATCH" && rest === "") {
          const member = membership(roomId, user.id);
          if (member.role !== "owner") {
            sendError(res, 403, "not_owner", "Only the room owner can rename this room.");
            return;
          }
          const body = await readJson(req);
          const name = String(body.name || "").trim().slice(0, 40);
          if (!name) {
            sendError(res, 400, "invalid_name", "Enter a room name.");
            return;
          }
          db.prepare("UPDATE rooms SET name = ? WHERE id = ?").run(name, roomId);
          send(res, 200, { room: roomSnapshot(roomId, user.id) });
          return;
        }

        if (method === "POST" && rest === "/members/remove") {
          const member = membership(roomId, user.id);
          if (member.role !== "owner") {
            sendError(res, 403, "not_owner", "Only the room owner can remove someone.");
            return;
          }
          const body = await readJson(req);
          const targetId = String(body.userId || "");
          if (!targetId || targetId === user.id) {
            sendError(res, 400, "invalid_member", "Choose another person to remove.");
            return;
          }
          if (!membership(roomId, targetId)) {
            sendError(res, 404, "not_a_member", "That person is not in this room.");
            return;
          }
          db.prepare("DELETE FROM memberships WHERE room_id = ? AND user_id = ?").run(roomId, targetId);
          partFrom({ db, state: featureState, calls }, roomId, targetId);
          appendEvent(roomId, user.id, "member.left", { userId: targetId });
          send(res, 200, { room: roomSnapshot(roomId, user.id) });
          return;
        }

        if (method === "POST" && rest === "/invites") {
          const code = inviteCode();
          db.prepare(`
            INSERT INTO invites (code, room_id, created_by, expires_at, revoked)
            VALUES (?, ?, ?, ?, 0)
          `).run(code, roomId, user.id, now() + config.inviteTtlSec * 1000);
          send(res, 201, {
            invite: {
              code,
              roomId,
              expiresAt: now() + config.inviteTtlSec * 1000,
              url: `${appName(resolvedDataDir)}://invite/${code}`,
            },
          });
          return;
        }

        if (method === "GET" && rest === "/invites") {
          const invites = db.prepare(`
            SELECT code, room_id, created_by, expires_at, accepted_by, revoked
            FROM invites
            WHERE room_id = ? AND revoked = 0 AND expires_at > ?
            ORDER BY expires_at DESC
          `).all(roomId, now()).map((invite) => ({
            code: invite.code,
            roomId: invite.room_id,
            createdBy: invite.created_by,
            expiresAt: invite.expires_at,
            acceptedBy: invite.accepted_by,
            url: `${appName(resolvedDataDir)}://invite/${invite.code}`,
          }));
          send(res, 200, { invites });
          return;
        }

        if (method === "GET" && rest === "/events") {
          const after = Number(url.searchParams.get("after") || 0);
          send(res, 200, { events: eventsAfter(roomId, after, user.id), revision: db.prepare("SELECT revision FROM rooms WHERE id = ?").get(roomId).revision });
          return;
        }

        if (method === "GET" && rest === "/poll") {
          noteLink(res, user.id, url.searchParams.get("device"));
          const after = Number(url.searchParams.get("after") || 0);
          const existing = eventsAfter(roomId, after, user.id);
          if (existing.length > 0) {
            send(res, 200, { events: existing });
            return;
          }
          const device = url.searchParams.get("device");
          const missed = device ? missedWords(roomId, user.id, device) : [];
          noteHeard(roomId, user.id, device);
          if (missed.length > 0) {
            send(res, 200, { events: missed });
            return;
          }
          await new Promise((resolve) => {
            let settled = false;
            const finish = (events) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              unsubscribe();
              noteHeard(roomId, user.id, device);
              send(res, 200, { events });
              resolve();
            };
            const timer = setTimeout(() => finish([]), config.pollTimeoutMs);
            const unsubscribe = hub.subscribe(roomId, (event) => {
              if (!canSee(user.id, event)) return;
              finish(passingTypes.has(event.type) ? [event] : eventsAfter(roomId, after, user.id));
            });
            req.on("close", () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              unsubscribe();
              resolve();
            });
          });
          return;
        }

        if (method === "GET" && rest === "/stream") {
          noteLink(res, user.id, url.searchParams.get("device"));
          const after = Number(url.searchParams.get("after") || 0);
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
            connection: "keep-alive",
            "access-control-allow-origin": "*",
          });
          res.flushHeaders?.();
          res.write(": connected\n\n");
          const writeEvent = (event) => {
            if (!canSee(user.id, event)) return;
            res.write(`id: ${event.revision}\n`);
            res.write(`event: ${event.type}\n`);
            res.write(`data: ${JSON.stringify(event)}\n\n`);
          };
          // All of it, because what comes next has a higher number and would hide what is missing.
          for (let missed = eventsAfter(roomId, after, user.id); missed.length; missed = eventsAfter(roomId, missed.at(-1).revision, user.id)) missed.forEach(writeEvent);
          const unsubscribe = hub.subscribe(roomId, writeEvent);
          const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
          req.on("close", () => {
            clearInterval(ping);
            unsubscribe();
          });
          return;
        }

        if (method === "POST" && rest === "/reactions") {
          if (!allow(`react:${user.id}`, config.reactionRateLimit)) {
            sendError(res, 429, "rate_limited", "Slow down a little.");
            return;
          }
          const body = await readJson(req);
          const kind = String(body.kind || "");
          if (!config.allowedReactions.includes(kind)) {
            sendError(res, 400, "invalid_reaction", "Unknown reaction.");
            return;
          }
          if (!canSendToRoom(roomId, user.id)) {
            sendError(res, 403, "blocked", "This room is blocked.");
            return;
          }
          const event = appendEvent(roomId, user.id, "reaction", { kind });
          send(res, 201, { event });
          return;
        }

        if (method === "POST" && rest === "/attention") {
          if (!allow(`attention:${user.id}`, config.attentionRateLimit)) {
            sendError(res, 429, "rate_limited", "Attention pings are limited.");
            return;
          }
          if (!canSendToRoom(roomId, user.id)) {
            sendError(res, 403, "blocked", "This room is blocked.");
            return;
          }
          const event = appendEvent(roomId, user.id, "attention", {});
          send(res, 201, { event });
          return;
        }
      }

      const revokeMatch = path.match(/^\/v1\/invites\/([^/]+)\/revoke$/);
      if (method === "POST" && revokeMatch) {
        const code = decodeURIComponent(revokeMatch[1]).trim().toUpperCase();
        const invite = db.prepare("SELECT * FROM invites WHERE code = ?").get(code);
        if (!invite || !membership(invite.room_id, user.id)) {
          sendError(res, 404, "invite_invalid", "That invite is invalid or expired.");
          return;
        }
        db.prepare("UPDATE invites SET revoked = 1 WHERE code = ?").run(code);
        send(res, 200, { ok: true, code });
        return;
      }

      if (method === "POST" && path === "/v1/invites/accept") {
        const body = await readJson(req);
        // Six characters are easy to type, so nobody may try many.
        if (!allow(`join:${user.id}`, config.joinRateLimit)) {
          sendError(res, 429, "rate_limited", "Too many attempts. Try again in a minute.");
          return;
        }
        const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        const invite = db.prepare("SELECT * FROM invites WHERE code = ?").get(code);
        // Each code lets in one person, and only while the one who wrote it is there.
        if (!invite || invite.revoked || invite.expires_at < now() || (invite.accepted_by && invite.accepted_by !== user.id) || !membership(invite.room_id, invite.created_by)) {
          sendError(res, 404, "invite_invalid", "That invite is invalid or expired.");
          return;
        }
        if (invite.created_by === user.id) {
          sendError(res, 400, "invite_self", "You cannot accept your own invite.");
          return;
        }
        if (blockedEitherWay(user.id, invite.created_by)) {
          sendError(res, 403, "blocked", "This invite is blocked.");
          return;
        }
        if (!hasPlaceFor(db, invite.room_id, user.id, config.roomCap)) {
          sendError(res, 409, "room_full", "This room already belongs to other people. Ask for an invitation to a new room.");
          return;
        }
        if (!membership(invite.room_id, user.id)) {
          db.prepare("INSERT INTO memberships (room_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)")
            .run(invite.room_id, user.id, now());
        }
        subscriptions.settle(user.id, invite.room_id);
        db.prepare("UPDATE invites SET accepted_by = ? WHERE code = ?").run(user.id, code);
        appendEvent(invite.room_id, user.id, "member.joined", { userId: user.id });
        send(res, 200, { room: roomSnapshot(invite.room_id, user.id) });
        return;
      }

      if (method === "POST" && path === "/v1/presence/heartbeat") {
        const body = await readJson(req);
        const availability = ["available", "busy", "quiet", "hidden"].includes(body.availability)
          ? body.availability
          : user.availability;
        const appState = body.appState === "inactive" ? "inactive" : "active";
        const roomId = body.roomId || null;
        if (roomId && !membership(roomId, user.id)) {
          sendError(res, 403, "not_a_member", "You are not in this room.");
          return;
        }
        const device = String(body.device || "").slice(0, 64);
        if (device) {
          const before = whereabouts.get(user.id)?.get(device);
          if (!whereabouts.has(user.id)) whereabouts.set(user.id, new Map());
          const devices = whereabouts.get(user.id);
          for (const [key, place] of devices) if (now() - place.at > 10 * 60_000) devices.delete(key);
          const page = config.pages.includes(body.page) ? body.page : null;
          const active = appState === "active";
          const moved = !before || before.page !== page || (active && !before.active);
          devices.set(device, { page, room: roomId, active, at: now(), changedAt: moved ? now() : before.changedAt });
          if (!active) {
            endLiveFor(featureState, user.id, device, appendEvent);
            calls.endFor(user.id, device);
          } else if (roomId && before?.room !== roomId) {
            // Opened in another room: nothing goes on in the last one.
            endLiveFor(featureState, user.id, device, appendEvent, roomId);
            calls.endFor(user.id, device, roomId);
          }
        }
        // An app that waits in the background does not make someone look present.
        const present = appState === "active" || Boolean(currentPlace(user.id));
        const previous = db.prepare("SELECT last_seen_at, app_state FROM presence WHERE user_id = ?").get(user.id);
        // Someone who timed out without closing the app comes back as news, even on the same page.
        if (previous && now() - previous.last_seen_at > config.presenceTimeoutSec * 1000) lastPresence.delete(user.id);
        const seenAt = !present && previous?.app_state === "inactive" ? previous.last_seen_at : now();
        db.prepare(`
          INSERT INTO presence (user_id, room_id, availability, last_seen_at, app_state)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            room_id = excluded.room_id,
            availability = excluded.availability,
            last_seen_at = excluded.last_seen_at,
            app_state = excluded.app_state
        `).run(user.id, roomId, availability, seenAt, present ? "active" : "inactive");
        db.prepare("UPDATE memberships SET seen_at = ? WHERE user_id = ? AND (? IS NULL OR room_id = ?)").run(seenAt, user.id, roomId, roomId);
        db.prepare("UPDATE users SET availability = ? WHERE id = ?").run(availability, user.id);
        publishPresence(user.id);
        send(res, 200, { presence: presenceFor(user.id) });
        return;
      }

      // The device is in a Focus, such as Do Not Disturb. It never says which one.
      if (method === "PUT" && path === "/v1/presence/focus") {
        const { focused } = await readJson(req);
        db.prepare(`
          INSERT INTO presence (user_id, availability, last_seen_at, app_state, focused_at) VALUES (?, ?, ?, 'inactive', ?)
          ON CONFLICT (user_id) DO UPDATE SET focused_at = excluded.focused_at
        `).run(user.id, user.availability, now(), focused ? now() : null);
        publishPresence(user.id);
        send(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && path === "/v1/blocks") {
        const body = await readJson(req);
        const targetId = String(body.userId || "");
        if (!targetId || targetId === user.id) {
          sendError(res, 400, "invalid_block", "Choose another user to block.");
          return;
        }
        if (!haveMet(db, user.id, targetId)) {
          sendError(res, 404, "not_found", "You have not been in a room with this person.");
          return;
        }
        db.prepare(`
          INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)
        `).run(user.id, targetId, now());
        send(res, 200, { ok: true });
        return;
      }

      if (method === "GET" && path === "/v1/blocks") {
        const blocks = db.prepare(`
          SELECT users.id, users.display_name, users.availability, blocks.created_at
          FROM blocks
          JOIN users ON users.id = blocks.blocked_id
          WHERE blocks.blocker_id = ?
          ORDER BY blocks.created_at DESC
        `).all(user.id).map((row) => ({
          id: row.id,
          displayName: row.display_name,
          availability: row.availability,
          createdAt: row.created_at,
        }));
        send(res, 200, { blocks });
        return;
      }

      if (method === "PUT" && path === "/v1/voice-mutes") {
        const body = await readJson(req);
        const mutedId = String(body.userId || "");
        if (!sharedRoom(db, user.id, mutedId)) {
          sendError(res, 400, "invalid_mute", "Choose another person to mute.");
          return;
        }
        db.prepare(body.muted
          ? "INSERT OR IGNORE INTO voice_mutes (user_id, muted_id) VALUES (?, ?)"
          : "DELETE FROM voice_mutes WHERE user_id = ? AND muted_id = ?").run(user.id, mutedId);
        send(res, 200, { ok: true });
        return;
      }

      const unblockMatch = path.match(/^\/v1\/blocks\/([^/]+)$/);
      if (method === "DELETE" && unblockMatch) {
        db.prepare("DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?").run(user.id, unblockMatch[1]);
        send(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && path === "/v1/reports") {
        const body = await readJson(req);
        const targetId = String(body.userId || "");
        const reason = String(body.reason || "").trim().slice(0, 280);
        if (!targetId || !reason) {
          sendError(res, 400, "invalid_report", "A target and reason are required.");
          return;
        }
        if (!haveMet(db, user.id, targetId)) {
          sendError(res, 404, "not_found", "You have not been in a room with this person.");
          return;
        }
        db.prepare("INSERT INTO reports (id, reporter_id, target_id, reason, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(id(), user.id, targetId, db.seal(reason), now());
        send(res, 201, { ok: true });
        return;
      }

      if (await stickies.handle({ req, res, method, path, user })) return;
      if (await thread({ res, method, path, url, user })) return;
      if (await allShared({ res, method, path, url, user })) return;
      if (await care.handle({ req, res, method, path, url, user })) return;
      if (await stickers.handle({ req, res, method, path, user })) return;
      if (await tunes.handle({ req, res, method, path, user })) return;
      if (await media.handle({ req, res, method, path, url, user })) return;
      if (await outside({ req, res, method, path, user })) return;
      if (await recording.handle({ req, res, method, path, user })) return;
      if (await calls.handle({ req, res, method, path, url, user })) return;
      if (await palettes.handle({ req, res, method, path, user })) return;
      if (await bodyLog.handle({ req, res, method, path, url, user })) return;
      if (await receipts({ req, res, method, path, user })) return;
      if (await nearness.handle({ req, res, method, path, user })) return;
      if (await workouts.handle({ req, res, method, path, url, user })) return;

      const handled = await handleFeatures({
        recording,
        care,
        notes,
        drawings,
        stickies,
        publishTo,
        calls,
        req,
        res,
        method,
        path,
        url,
        user,
        db,
        state: featureState,
        appendEvent,
        requireMember,
        isMember: (roomId, userId) => Boolean(membership(roomId, userId)),
        roomMembers,
        blockedEitherWay,
        canSendToRoom,
        allow,
        now,
        dataDir: resolvedDataDir,
        isSilent,
        isSold: subscriptions.needed,
        voiceMuted,
        push,
      });
      if (handled) return;

      sendError(res, 404, "not_found", "No route for that request.");
    } catch (error) {
      // Only what kind of thing went wrong: the message or the address could hold what somebody wrote.
      if (!(error instanceof SyntaxError) && error.status !== 413) console.error(`A request failed: ${req.method} (${error.code ?? error.name})`);
      const message = error instanceof SyntaxError ? "Invalid JSON." : error.status === 413 ? "Payload too large." : "Unexpected server error.";
      sendError(res, error instanceof SyntaxError ? 400 : error.status === 413 ? 413 : 500, "bad_request", message);
    }
  }

  const server = createServer(handle);
  // Longer than phones and the tunnel keep a quiet connection, so it never closes just as they use it again.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  server.on("close", () => {
    clearInterval(sweep);
    clearInterval(nearSweep);
    for (const link of links.values()) clearTimeout(link.timer);
    links.clear();
    push.close();
  });
  /** For the dashboard of whoever runs the server. */
  const status = () => ({ key: push.enabled(), last: db.prepare("SELECT max(reached_at) AS at FROM devices").get().at ?? null, connected: links.size });
  return { server, db, status };
}

export function startServer({ onListening, onError } = {}) {
  const { publicUrl } = config;
  const reach = { key: loadServerKey(config.dataDir), home: () => publicUrl ? null : homeAddress(config.port), away: publicUrl, isPublic: Boolean(publicUrl), openToApple: isOpenToApple(config.dataDir) };
  const { server, db, status } = createApp({ reach });
  const timer = setInterval(() => {
    runRetention(db, config.dataDir);
    forgetStrangers(db);
  }, 60 * 60 * 1000);
  timer.unref?.();
  if (onError) server.on("error", onError);
  server.listen(config.port, config.host, () => {
    console.log(`Hugsper API listening on http://${config.host}:${config.port}`);
    onListening?.(reach, { db, status });
  });
  return server;
}
