import { recordingName, refuseName } from "./recording.js";
import { forgetStrangers, sharedRoom } from "./apart.js";
import { forgetEmptyRooms, forgetFiles } from "./forget.js";
import { forgetWorkouts } from "./workouts.js";
import { quietText } from "./quiet.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { readBody, readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";
import { isCanvasType } from "./canvas.js";
import { nextTime, parseRepeat, validTimeZone } from "./repeat.js";

const LIVE_CHUNK_MAX_AGE_MS = 3_000;
const HEALTH_METRICS = new Set(["steps", "stand", "sit", "active", "heartRate", "liveHeartRate", "weight", "cycle", "cycleEdit", "workouts"]);
/** Minutes per activity in a day, and metres swum. */
const ACTIVITIES = ["walk", "run", "cycle", "swim"];
/** What each switch covers. Turning it off deletes these. */
const HEALTH_FIELDS = {
  steps: ["steps"], stand: ["standMinutes"], sit: ["sitMinutes", "stillSince", "stillAt"], active: ["active", "moving"], heartRate: ["heartRate"],
};

export function createFeatureState() {
  return { live: new Map() };
}

function liveRoom(state, roomId) {
  if (!state.live.has(roomId)) {
    state.live.set(roomId, { participants: new Map(), chunks: [], nextSeq: 1, waiters: new Set() });
  }
  return state.live.get(roomId);
}

export async function handleFeatures(ctx) {
  const { req, res, method, path, url, user, db, state, appendEvent, requireMember, roomMembers, blockedEitherWay, canSendToRoom, allow, now, dataDir, isSilent, voiceMuted, push, care, publishTo, notes, drawings, calls, isMember, recording, stickies, isSold } = ctx;

  if (await notes(ctx) || await drawings.handle(ctx)) return true;

  const roomMatch = path.match(/^\/v1\/rooms\/([^/]+)(\/.*)?$/);
  if (roomMatch) {
    const roomId = roomMatch[1];
    const rest = roomMatch[2] || "";
    if (!requireMember(res, roomId, user.id)) return true;

    if (method === "POST" && rest === "/leave") {
      const leaving = db.prepare("SELECT role FROM memberships WHERE room_id = ? AND user_id = ?").get(roomId, user.id);
      db.prepare("DELETE FROM memberships WHERE room_id = ? AND user_id = ?").run(roomId, user.id);
      partFrom(ctx, roomId, user.id);
      if (leaving?.role === "owner") {
        const next = db.prepare("SELECT user_id FROM memberships WHERE room_id = ? ORDER BY joined_at ASC LIMIT 1").get(roomId);
        if (next) db.prepare("UPDATE memberships SET role = 'owner' WHERE room_id = ? AND user_id = ?").run(roomId, next.user_id);
      }
      appendEvent(roomId, user.id, "member.left", { userId: user.id });
      forgetEmptyRooms(db, dataDir);
      send(res, 200, { ok: true });
      return true;
    }

    if (method === "GET" && rest === "/canvas") {
      send(res, 200, { canvas: drawings.current(roomId, user.id) });
      return true;
    }

    if (method === "POST" && rest === "/canvas") {
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      const body = await readJson(req);
      const type = String(body.type || "");
      if (!isCanvasType(type)) {
        sendError(res, 400, "invalid_canvas", "Unknown canvas action.");
        return true;
      }
      const payload = {
        strokeId: body.strokeId || null,
        stampId: body.stampId || null,
        color: body.color || null,
        width: body.width ?? null,
        points: Array.isArray(body.points) ? body.points.slice(0, 80) : [],
        emoji: body.emoji || null,
        x: body.x ?? null,
        y: body.y ?? null,
        scale: body.scale ?? null,
        rotation: body.rotation ?? null,
        stretchX: body.stretchX ?? null,
        stretchY: body.stretchY ?? null,
      };
      if (type.endsWith(".erase")) payload.undoable = true;
      const event = stickies.line(roomId, user.id, type, payload, body.noteId ? String(body.noteId) : null);
      if (!event) sendError(res, 404, "not_found", "This note was deleted.");
      else send(res, 201, { event });
      return true;
    }

    if (method === "POST" && rest === "/haptics") {
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      if (!allow(`haptic:${user.id}`, config.hapticRateLimit)) {
        sendError(res, 429, "rate_limited", "Haptic phrases are limited.");
        return true;
      }
      const body = await readJson(req);
      const phrase = String(body.phrase || "");
      if (!config.allowedHaptics.includes(phrase)) {
        sendError(res, 400, "invalid_haptic", "Unknown haptic phrase.");
        return true;
      }
      const event = appendEvent(roomId, user.id, "haptic", { phrase });
      send(res, 201, { event });
      return true;
    }

    if (method === "POST" && rest === "/touches") {
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      if (!allow(`touch:${user.id}`, config.touchRateLimit)) {
        sendError(res, 429, "rate_limited", "Touch sharing is limited.");
        return true;
      }
      const body = await readJson(req);
      const phase = String(body.phase || "");
      const gesture = String(body.gesture || "");
      if (!["begin", "move", "end"].includes(phase) || !["tap", "press", "hold", "drag", "flick", "tickle", "beat"].includes(gesture)) {
        sendError(res, 400, "invalid_touch", "Unknown touch.");
        return true;
      }
      const clamp = (value, fallback) => {
        const number = Number(value);
        if (!Number.isFinite(number)) return fallback;
        return Math.min(1, Math.max(0, number));
      };
      db.prepare("DELETE FROM events WHERE room_id = ? AND type = 'touch' AND created_at < ?").run(roomId, now() - 10 * 60 * 1000);
      const noteId = body.noteId && stickies.has(roomId, user.id, String(body.noteId)) ? String(body.noteId) : undefined;
      const event = appendEvent(roomId, user.id, "touch", {
        noteId,
        phase,
        gesture,
        x: clamp(body.x, 0.5),
        y: clamp(body.y, 0.5),
        intensity: clamp(body.intensity, 0.4),
      });
      send(res, 201, { event });
      return true;
    }

    if (method === "POST" && rest === "/taps") {
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      if (!allow(`tap:${user.id}`, config.tapRateLimit)) {
        sendError(res, 429, "rate_limited", "Taps are limited.");
        return true;
      }
      const body = await readJson(req);
      const intensity = Math.min(3, Math.max(1, Number(body.intensity || 1)));
      const event = appendEvent(roomId, user.id, "tap", { intensity });
      send(res, 201, { event });
      return true;
    }

    if (method === "GET" && rest === "/voice") {
      const clips = db.prepare(`
        SELECT voice_clips.id, voice_clips.room_id, voice_clips.author_id, voice_clips.duration_ms, voice_clips.created_at, voice_clips.kind, voice_clips.revision, users.display_name
        FROM voice_clips
        JOIN users ON users.id = voice_clips.author_id
        WHERE voice_clips.room_id = ? AND (voice_clips.kind = 'conversation'
          OR voice_clips.id IN (SELECT id FROM voice_clips WHERE room_id = ? AND kind IS NULL ORDER BY created_at DESC LIMIT 30))
        ORDER BY voice_clips.created_at DESC
      `).all(roomId, roomId).filter((clip) => clip.author_id === user.id || !blockedEitherWay(user.id, clip.author_id)).map(shownClip);
      send(res, 200, { clips });
      return true;
    }

    if (method === "GET" && rest === "/reminders") {
      const reminders = db.prepare(`
        SELECT * FROM reminders
        WHERE room_id = ?
          AND (assignee_id IS NULL OR assignee_id = ? OR created_by = ?)
        ORDER BY due_at ASC
      `).all(roomId, user.id, user.id);
      send(res, 200, { reminders: reminders.map((row) => publicReminder(db, row)) });
      return true;
    }

    if (method === "POST" && rest === "/reminders") {
      const body = await readJson(req);
      const title = String(body.title || "").trim().slice(0, 80);
      const dueAt = Number(body.dueAt);
      const assigneeId = body.assigneeId ? String(body.assigneeId) : null;
      const repeat = parseRepeat(body.repeat);
      if (!title || !Number.isFinite(dueAt) || repeat === undefined) {
        sendError(res, 400, "invalid_reminder", "A title and due time are required.");
        return true;
      }
      if (assigneeId && !db.prepare("SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?").get(roomId, assigneeId)) {
        sendError(res, 400, "invalid_assignee", "That person is not in this room.");
        return true;
      }
      const reminderId = id();
      db.prepare(`
        INSERT INTO reminders (id, room_id, created_by, title, due_at, status, snooze_until, updated_at, assignee_id, repeat, anchor_at, time_zone)
        VALUES (?, ?, ?, ?, ?, 'open', NULL, ?, ?, ?, ?, ?)
      `).run(reminderId, roomId, user.id, db.seal(title), ...Object.values(firstTime(dueAt, repeat, body.timeZone, now(), assigneeId)));
      const reminder = publicReminder(db, db.prepare("SELECT * FROM reminders WHERE id = ?").get(reminderId));
      appendEvent(roomId, user.id, "reminder.updated", { reminderId, status: "open", assigneeId });
      send(res, 201, { reminder });
      return true;
    }

    if (method === "POST" && rest === "/voice") {
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      // A recorded conversation is a voice message too, only longer.
      const kind = req.headers["x-kind"] === "conversation" ? "conversation" : null;
      const durationMs = Math.min(kind ? 4 * 60 * 60_000 : 30_000, Math.max(0, Number(req.headers["x-duration-ms"] || 0)));
      const audio = await readBody(req, config.voiceMaxBytes);
      if (audio.length < 16) {
        sendError(res, 400, "invalid_voice", "Voice message is empty.");
        return true;
      }
      const named = kind && recordingName(req.headers["x-recording"]);
      if (kind && !named) return refuseName(res, req.headers["x-recording"]);
      const known = named && db.prepare("SELECT room_id, author_id FROM voice_clips WHERE id = ?").get(named);
      if (known) {
        // The app then deletes its own copy, so this must really be the same recording.
        if (known.room_id !== roomId || known.author_id !== user.id) return refuseName(res, named);
        sendError(res, 409, "taken", "This recording is already here.");
        return true;
      }
      if (named && recording.isDiscarded(roomId, named)) {
        sendError(res, 410, "discarded", "This recording was discarded.");
        return true;
      }
      const voiceId = named || id();
      const filePath = join(dataDir, "voice", `${voiceId}.m4a`);
      db.vault.writeFile(filePath, audio);
      db.prepare(`
        INSERT INTO voice_clips (id, room_id, author_id, duration_ms, path, created_at, kind)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(voiceId, roomId, user.id, durationMs, filePath, now(), kind);
      const event = appendEvent(roomId, user.id, "voice", { voiceId, durationMs: String(durationMs), kind: kind || undefined });
      db.prepare("UPDATE voice_clips SET revision = ? WHERE id = ?").run(event.revision, voiceId);
      send(res, 201, { event, voice: { id: voiceId, durationMs } });
      return true;
    }

    if (rest === "/live" || rest.startsWith("/live/")) {
      endSilentLive(state, isSilent, appendEvent);
      // Speaking and listening show that the device is there, whatever its other connections do.
      const mine = state.live.get(roomId)?.participants.get(user.id);
      if (mine && rest.startsWith("/live/chunk")) Object.assign(mine, { seenAt: now(), away: false });
    }

    /** Who is live, and whom this person does not want to hear. */
    const shownLive = (live) => ({ ...publicLive(live), muted: roomMembers(roomId).map((member) => member.id).filter((memberId) => voiceMuted(user.id, memberId)) });

    if (method === "GET" && rest === "/live") {
      const live = liveRoom(state, roomId);
      send(res, 200, { live: shownLive(live) });
      return true;
    }

    if (method === "POST" && rest === "/live/join") {
      const body = await readJson(req);
      const live = liveRoom(state, roomId);
      // Like a walkie-talkie: a mute is for one conversation. A new one starts with everyone heard, and who talks also listens.
      const isNew = [...live.participants.values()].every((person) => person.userId === user.id || person.away);
      const unmute = db.prepare("DELETE FROM voice_mutes WHERE user_id = ? AND muted_id = ?");
      for (const member of roomMembers(roomId)) {
        unmute.run(user.id, member.id);
        if (isNew) unmute.run(member.id, user.id);
      }
      live.participants.set(user.id, {
        userId: user.id,
        displayName: user.display_name,
        micMuted: Boolean(body.micMuted),
        listenMuted: Boolean(body.listenMuted),
        joinedAt: now(),
        seenAt: now(),
        device: String(body.device || "").slice(0, 64) || null,
      });
      // A live video brings its own message.
      appendEvent(roomId, user.id, "live.joined", { userId: user.id, video: calls.has(roomId, user.id) || undefined, starts: isNew || undefined });
      send(res, 200, { live: shownLive(live) });
      return true;
    }

    if (method === "POST" && rest === "/live/leave") {
      const live = liveRoom(state, roomId);
      live.participants.delete(user.id);
      appendEvent(roomId, user.id, "live.left", { userId: user.id });
      send(res, 200, { live: shownLive(live) });
      return true;
    }

    if (method === "POST" && rest === "/live/state") {
      const body = await readJson(req);
      const live = liveRoom(state, roomId);
      const current = live.participants.get(user.id);
      if (!current) {
        sendError(res, 409, "not_in_live", "Join the live room first.");
        return true;
      }
      current.micMuted = Boolean(body.micMuted);
      current.listenMuted = Boolean(body.listenMuted);
      // Everyone in the conversation sees that it is being recorded.
      if (body.recording != null) current.recording = Boolean(body.recording);
      appendEvent(roomId, user.id, "live.state", {
        userId: user.id,
        recording: current.recording ? "true" : undefined,
        micMuted: String(current.micMuted),
        listenMuted: String(current.listenMuted),
      });
      send(res, 200, { live: shownLive(live) });
      return true;
    }

    if (method === "POST" && rest === "/live/chunk") {
      const live = liveRoom(state, roomId);
      const current = live.participants.get(user.id);
      if (!current || current.micMuted) {
        sendError(res, 409, "mic_closed", "Microphone is not sending.");
        return true;
      }
      const audio = await readBody(req, config.audioChunkMaxBytes);
      const chunk = { seq: live.nextSeq++, userId: user.id, audio: audio.toString("base64"), createdAt: now() };
      live.chunks.push(chunk);
      if (live.chunks.length > 100) live.chunks.splice(0, live.chunks.length - 100);
      send(res, 201, { seq: chunk.seq });
      for (const wake of [...live.waiters]) wake();
      return true;
    }

    if (method === "GET" && rest === "/live/chunks") {
      const live = liveRoom(state, roomId);
      const asked = Number(url.searchParams.get("after") || 0);
      // The numbers start again with the server. Someone who listened before that is ahead of them.
      const after = asked < live.nextSeq ? asked : 0;
      const fresh = () => !isMember(roomId, user.id) ? [] : live.chunks.filter((chunk) => chunk.seq > after
        && chunk.userId !== user.id
        && now() - chunk.createdAt < LIVE_CHUNK_MAX_AGE_MS
        && !blockedEitherWay(user.id, chunk.userId)
        && !voiceMuted(user.id, chunk.userId));
      const waitMs = Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), config.pollTimeoutMs);
      if (waitMs > 0 && fresh().length === 0) {
        // Hold the request until audio arrives, so the listener does not lose time between checks.
        await new Promise((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            live.waiters.delete(wake);
            res.off("close", finish);
            resolve();
          };
          const wake = () => { if (fresh().length > 0) finish(); };
          const timer = setTimeout(finish, waitMs);
          live.waiters.add(wake);
          res.on("close", finish);
        });
        if (res.destroyed) return true;
      }
      send(res, 200, { chunks: fresh() });
      return true;
    }
  }

  const reminderMatch = path.match(/^\/v1\/reminders\/([^/]+)(?:\/(complete|snooze))?$/);
  if (reminderMatch && (reminderMatch[2] ? method === "POST" : ["PATCH", "DELETE"].includes(method))) {
    const reminder = db.prepare("SELECT * FROM reminders WHERE id = ?").get(reminderMatch[1]);
    if (!reminder || !requireMember(res, reminder.room_id, user.id)) {
      if (!reminder) sendError(res, 404, "not_found", "Reminder not found.");
      return true;
    }
    if (reminder.assignee_id && reminder.assignee_id !== user.id && reminder.created_by !== user.id) {
      sendError(res, 403, "forbidden", "That reminder is for someone else.");
      return true;
    }
    if (method === "DELETE") {
      db.prepare("DELETE FROM reminders WHERE id = ?").run(reminder.id);
      appendEvent(reminder.room_id, user.id, "reminder.updated", { reminderId: reminder.id, status: "deleted" });
      send(res, 200, { ok: true });
      return true;
    }
    if (method === "PATCH") {
      const body = await readJson(req);
      const title = String(body.title || "").trim().slice(0, 80);
      const dueAt = Number(body.dueAt);
      const repeat = parseRepeat(body.repeat);
      const assigneeId = body.assigneeId ? String(body.assigneeId) : null;
      if (!title || !Number.isFinite(dueAt) || repeat === undefined) {
        sendError(res, 400, "invalid_reminder", "A title and due time are required.");
        return true;
      }
      if (assigneeId && !db.prepare("SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?").get(reminder.room_id, assigneeId)) {
        sendError(res, 400, "invalid_assignee", "That person is not in this room.");
        return true;
      }
      db.prepare(`
        UPDATE reminders SET title = ?, status = 'open', snooze_until = NULL,
          due_at = ?, updated_at = ?, assignee_id = ?, repeat = ?, anchor_at = ?, time_zone = ? WHERE id = ?
      `).run(db.seal(title), ...Object.values(firstTime(dueAt, repeat, body.timeZone, now(), assigneeId)), reminder.id);
    } else if (reminderMatch[2] === "complete" && reminder.repeat) {
      // A repeating reminder is never finished. It moves on to its next time.
      const next = nextTime(series(reminder), Math.max(now(), reminder.due_at));
      db.prepare("UPDATE reminders SET due_at = ?, snooze_until = NULL, updated_at = ? WHERE id = ?").run(next, now(), reminder.id);
    } else if (reminderMatch[2] === "complete") {
      db.prepare("UPDATE reminders SET status = 'done', updated_at = ? WHERE id = ?").run(now(), reminder.id);
    } else {
      const body = await readJson(req);
      const minutes = Math.min(24 * 60, Math.max(1, Number(body.minutes || 10)));
      db.prepare("UPDATE reminders SET snooze_until = ?, due_at = ?, updated_at = ? WHERE id = ?")
        .run(now() + minutes * 60_000, now() + minutes * 60_000, now(), reminder.id);
    }
    const updated = publicReminder(db, db.prepare("SELECT * FROM reminders WHERE id = ?").get(reminder.id));
    appendEvent(reminder.room_id, user.id, "reminder.updated", { reminderId: reminder.id, status: updated.status });
    send(res, 200, { reminder: updated });
    return true;
  }

  const voiceMatch = path.match(/^\/v1\/voice\/([^/]+)$/);
  if (voiceMatch && ["GET", "DELETE"].includes(method)) {
    const clip = db.prepare("SELECT * FROM voice_clips WHERE id = ?").get(voiceMatch[1]);
    if (!clip || !requireMember(res, clip.room_id, user.id)) {
      if (!clip) sendError(res, 404, "not_found", "Voice message not found.");
      return true;
    }
    if (clip.author_id !== user.id && blockedEitherWay(user.id, clip.author_id)) {
      sendError(res, 404, "not_found", "Voice message not found.");
      return true;
    }
    if (method === "DELETE") {
      // Either of the two can delete it, for both, whoever spoke.
      if (clip.kind === "conversation") recording.discard(clip.room_id, clip.id);
      forgetFiles(db, dataDir, "voice_clips", "id", clip.id);
      db.prepare("DELETE FROM voice_clips WHERE id = ?").run(clip.id);
      appendEvent(clip.room_id, user.id, "voice.changed", { voiceId: clip.id, removed: true });
      send(res, 200, { ok: true });
      return true;
    }
    if (!existsSync(clip.path)) {
      sendError(res, 404, "not_found", "Voice message is gone.");
      return true;
    }
    const audio = db.vault.readFile(clip.path);
    res.writeHead(200, { "content-type": "audio/mp4", "cache-control": "no-store" });
    res.end(audio);
    return true;
  }

  if (method === "POST" && path === "/v1/health/consent") {
    const body = await readJson(req);
    const partnerId = String(body.partnerId || "");
    const metric = String(body.metric || "");
    const granted = body.granted ? 1 : 0;
    if (!partnerId || !HEALTH_METRICS.has(metric)) {
      sendError(res, 400, "invalid_consent", "Choose a partner and a metric.");
      return true;
    }
    if (!sharedRoom(db, user.id, partnerId) || blockedEitherWay(user.id, partnerId)) {
      sendError(res, 403, "not_partners", "Health sharing needs a shared room.");
      return true;
    }
    db.prepare(`
      INSERT INTO health_consents (owner_id, partner_id, metric, granted, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_id, partner_id, metric) DO UPDATE SET granted = excluded.granted, updated_at = excluded.updated_at
    `).run(user.id, partnerId, metric, granted, now());
    if (!granted) care.forget(user.id, partnerId);
    // Sharing the cycle again later must not also allow changes again.
    if (!granted && metric === "cycle") db.prepare("UPDATE health_consents SET granted = 0 WHERE owner_id = ? AND partner_id = ? AND metric = 'cycleEdit'").run(user.id, partnerId);
    // Being told about workouts is a part of sharing activity, and has to be chosen again after it.
    if (!granted && metric === "active") db.prepare("UPDATE health_consents SET granted = 0 WHERE owner_id = ? AND partner_id = ? AND metric = 'workouts'").run(user.id, partnerId);
    if (!granted) forgetWorkouts(db, now());
    publishTo(sharedRoom(db, user.id, partnerId), user.id, partnerId, "health");
    if (!granted && metric === "liveHeartRate") {
      db.prepare("DELETE FROM live_heart WHERE owner_id = ? AND partner_id = ?").run(user.id, partnerId);
    }
    if (!granted) {
      const rows = db.prepare("SELECT day, payload FROM health_summaries WHERE owner_id = ? AND partner_id = ?")
        .all(user.id, partnerId);
      for (const row of rows) {
        const payload = JSON.parse(row.payload);
        for (const key of HEALTH_FIELDS[metric] || []) delete payload[key];
        const remaining = Object.values(HEALTH_FIELDS).flat().some((key) => payload[key] != null);
        if (remaining) {
          db.prepare("UPDATE health_summaries SET payload = ?, updated_at = ? WHERE owner_id = ? AND partner_id = ? AND day = ?")
            .run(db.seal(JSON.stringify(payload)), now(), user.id, partnerId, row.day);
        } else {
          db.prepare("DELETE FROM health_summaries WHERE owner_id = ? AND partner_id = ? AND day = ?")
            .run(user.id, partnerId, row.day);
        }
      }
    }
    send(res, 200, { ok: true, metric, granted: Boolean(granted) });
    return true;
  }

  if (method === "GET" && path === "/v1/health/consent") {
    const partnerId = url.searchParams.get("partnerId");
    const rows = db.prepare("SELECT metric, granted, updated_at FROM health_consents WHERE owner_id = ? AND partner_id = ?")
      .all(user.id, partnerId);
    send(res, 200, { consents: rows });
    return true;
  }

  if (method === "POST" && path === "/v1/health/summary") {
    const body = await readJson(req);
    const partnerId = String(body.partnerId || "");
    const day = String(body.day || "");
    if (!partnerId || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      sendError(res, 400, "invalid_summary", "Partner and day are required.");
      return true;
    }
    if (blockedEitherWay(user.id, partnerId)) {
      sendError(res, 403, "blocked", "This room is blocked.");
      return true;
    }
    const roomId = sharedRoom(db, user.id, partnerId);
    const allowed = grantedMetrics(db, user.id, partnerId);
    const number = (metric, value) => (allowed.has(metric) && value != null && Number.isFinite(Number(value)) ? Number(value) : null);
    const fresh = {
      steps: number("steps", body.steps),
      standMinutes: number("stand", body.standMinutes),
      sitMinutes: number("sit", body.sitMinutes),
      heartRate: allowed.has("heartRate") && body.heartRate ? body.heartRate : null,
    };
    const still = number("sit", body.stillMinutes);
    const active = {};
    if (allowed.has("active") && body.active && typeof body.active === "object") {
      for (const [key, most] of [...ACTIVITIES.map((name) => [name, 1440]), ["swimMeters", 100_000]]) {
        const value = Number(body.active[key]);
        if (body.active[key] != null && value >= 0 && value <= most) active[key] = value;
      }
    }
    const moving = allowed.has("active") && ACTIVITIES.includes(body.moving) ? body.moving : null;
    if (!roomId || (still == null && !moving && Object.keys(active).length === 0 && Object.values(fresh).every((value) => value == null))) {
      sendError(res, 403, "no_consent", "No authorized health metrics to store.");
      return true;
    }
    // iPhone and watch both report, and not always everything. What one leaves out must not erase the rest.
    const row = db.prepare("SELECT payload FROM health_summaries WHERE owner_id = ? AND partner_id = ? AND day = ?").get(user.id, partnerId, day);
    const payload = { ...(row ? JSON.parse(row.payload) : {}), day, updatedAt: now() };
    for (const [key, value] of Object.entries(fresh)) {
      if (value == null) continue;
      // These only grow during a day. The device that saw more is right.
      payload[key] = ["steps", "standMinutes"].includes(key) ? Math.max(value, payload[key] ?? 0) : value;
    }
    // Two devices look at one body, so the one that saw more, or saw movement last, is right.
    for (const [key, value] of Object.entries(active)) payload.active = { ...payload.active, [key]: Math.max(value, payload.active?.[key] ?? 0) };
    if (moving) payload.moving = { kind: moving, since: now() - Math.min(1440, Math.max(0, Number(body.movingMinutes) || 0)) * 60_000, at: now() };
    if (still != null && still >= 0) {
      payload.stillSince = Math.max(now() - still * 60_000, payload.stillSince ?? 0);
      payload.stillAt = now();
    }
    db.prepare(`
      INSERT INTO health_summaries (owner_id, partner_id, day, payload, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_id, partner_id, day) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).run(user.id, partnerId, day, db.seal(JSON.stringify(payload)), now());
    const heart = fresh.heartRate;
    const bpm = heart?.latest != null && now() - Number(heart.at) < 15 * 60_000 ? Number(heart.latest) : null;
    care.check(user.id, partnerId, { heartHigh: bpm ?? NaN, heartLow: bpm ?? NaN, still: still ?? NaN, steps: fresh.steps ?? NaN }, day);
    publishTo(roomId, user.id, partnerId, "health");
    send(res, 200, { summary: payload });
    return true;
  }

  if (method === "GET" && path === "/v1/health/summary") {
    const ownerId = url.searchParams.get("ownerId");
    const day = url.searchParams.get("day");
    if (ownerId === user.id) {
      sendError(res, 400, "invalid_owner", "Fetch a partner summary, not your own.");
      return true;
    }
    if (blockedEitherWay(user.id, ownerId) || !sharedRoom(db, user.id, ownerId)) {
      send(res, 200, { summary: null });
      return true;
    }
    const allowed = grantedMetrics(db, ownerId, user.id);
    const shared = [...allowed];
    // In another time zone their day may have another date.
    const row = db.prepare("SELECT day, payload, updated_at FROM health_summaries WHERE owner_id = ? AND partner_id = ? AND day = ?").get(ownerId, user.id, day)
      || db.prepare("SELECT day, payload, updated_at FROM health_summaries WHERE owner_id = ? AND partner_id = ? AND updated_at > ? ORDER BY day DESC")
        .get(ownerId, user.id, now() - 6 * 60 * 60_000);
    if (!row || allowed.size === 0) {
      send(res, 200, { summary: null, shared });
      return true;
    }
    const stored = JSON.parse(row.payload);
    const summary = { day: row.day, updatedAt: row.updated_at };
    for (const [metric, keys] of Object.entries(HEALTH_FIELDS)) {
      if (allowed.has(metric)) for (const key of keys) if (stored[key] != null) summary[key] = stored[key];
    }
    send(res, 200, { summary, shared });
    return true;
  }

  if (method === "POST" && path === "/v1/devices/test") {
    if (!allow(`push-test:${user.id}`, { windowMs: 60_000, max: 5 })) {
      sendError(res, 429, "rate_limited", "Wait a minute and try again.");
      return true;
    }
    // Asked for by the person, so it comes in quiet times too.
    const { delivered, reason } = await push.notify(user.id, { title: "Hugsper", body: "This is how news arrives, also while Hugsper is closed.", type: "test" });
    send(res, 200, { ok: delivered, reason });
    return true;
  }

  if (method === "DELETE" && path === "/v1/devices") {
    const { token } = await readJson(req);
    db.prepare("DELETE FROM devices WHERE token = ? AND user_id = ?").run(String(token || ""), user.id);
    send(res, 200, { ok: true });
    return true;
  }

  if (method === "POST" && path === "/v1/devices") {
    const body = await readJson(req);
    const token = String(body.token || "").trim();
    const platform = body.platform === "watch" ? "watch" : "ios";
    const kind = ["widgets", "calls"].includes(body.kind) ? body.kind : "app", device = String(body.device || "").slice(0, 64) || null;
    // Only the name of a file on the device. The sound itself never comes here.
    const sound = /^[\w-]{1,60}\.(caf|wav)$/.test(body.sound) ? body.sound : null;
    // What may ring like a phone call there. Only what the person turned on.
    const rings = kind === "calls" ? ["live", "video"].filter((what) => Array.isArray(body.rings) && body.rings.includes(what)).join() : null;
    if (!token || token.length > 400 || !/^[\w-]+$/.test(token)) {
      sendError(res, 400, "invalid_device", "A device token is required.");
      return true;
    }
    // Which app this is. The app with the new name says so; the app before it sends nothing.
    const app = [`app.hugsper.phone`, `app.hugsper.phone.watchapp`].includes(body.app) && body.app.endsWith(".watchapp") === (platform === "watch") ? body.app : null;
    db.prepare(`
      INSERT INTO devices (token, user_id, platform, updated_at, time_sensitive, kind, device, quiet, sound, rings, app) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform, updated_at = excluded.updated_at,
        time_sensitive = excluded.time_sensitive, kind = excluded.kind, device = excluded.device, quiet = excluded.quiet, sound = excluded.sound, rings = excluded.rings, app = excluded.app
    `).run(token, user.id, platform, now(), body.timeSensitive === true ? 1 : 0, kind, device, quietText(body.quiet), sound, rings, app);
    if (rings === "") db.prepare("DELETE FROM devices WHERE token = ?").run(token);
    // Apple gives a device a new token now and then. The old one would ring a second time.
    // The app before the rename never takes the place of the new one.
    if (device) db.prepare("DELETE FROM devices WHERE device = ? AND kind = ? AND token != ? AND (? IS NOT NULL OR app IS NULL)").run(device, kind, token, app);
    send(res, 200, { ok: true, delivery: push.enabled() ? "push" : "stored" });
    return true;
  }

  if (method === "POST" && path === "/v1/health/live") {
    const body = await readJson(req);
    const partnerId = String(body.partnerId || "");
    const bpm = Number(body.bpm);
    if (!partnerId || !Number.isFinite(bpm) || bpm < 30 || bpm > 220) {
      sendError(res, 400, "invalid_heart", "Send one partner and a heart rate.");
      return true;
    }
    if (!sharedRoom(db, user.id, partnerId) || blockedEitherWay(user.id, partnerId)) {
      sendError(res, 403, "not_partners", "Health sharing needs a shared room.");
      return true;
    }
    const consent = db.prepare(`
      SELECT granted FROM health_consents
      WHERE owner_id = ? AND partner_id = ? AND metric = 'liveHeartRate'
    `).get(user.id, partnerId);
    if (!consent?.granted) {
      sendError(res, 403, "consent_required", "Live heart rate is off until you share it.");
      return true;
    }
    const sampledAt = now();
    db.prepare(`
      INSERT INTO live_heart (owner_id, partner_id, bpm, sampled_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(owner_id, partner_id) DO UPDATE SET bpm = excluded.bpm, sampled_at = excluded.sampled_at
    `).run(user.id, partnerId, bpm, sampledAt);
    care.check(user.id, partnerId, { heartHigh: bpm, heartLow: bpm }, "");
    send(res, 200, { ok: true, sampledAt });
    return true;
  }

  if (method === "GET" && path === "/v1/health/live") {
    const partnerId = url.searchParams.get("partnerId") || "";
    if (!partnerId || !sharedRoom(db, user.id, partnerId) || blockedEitherWay(user.id, partnerId)) {
      sendError(res, 403, "not_partners", "Health sharing needs a shared room.");
      return true;
    }
    const consent = db.prepare(`
      SELECT granted FROM health_consents
      WHERE owner_id = ? AND partner_id = ? AND metric = 'liveHeartRate'
    `).get(partnerId, user.id);
    if (!consent?.granted) {
      send(res, 200, { heart: null });
      return true;
    }
    const row = db.prepare("SELECT bpm, sampled_at FROM live_heart WHERE owner_id = ? AND partner_id = ?")
      .get(partnerId, user.id);
    send(res, 200, {
      heart: row ? { bpm: row.bpm, sampledAt: row.sampled_at } : null,
    });
    return true;
  }

  if (method === "GET" && path === "/v1/privacy") {
    send(res, 200, {
      contact: "info@hugsper.com",
      summary: "Hugsper stores account, room, and optional health-summary data so partners can stay in touch. Whoever runs this server is responsible for it; the provider of Hugsper can be written to at info@hugsper.com. About using the app, it also keeps whether you are there, busy (if you allow Focus), or back nearby, what was delivered or seen, whom you blocked or reported, what you allowed and when, and the address Apple or ntfy needs to reach your device. Health sharing is off until you grant each metric to one partner. Voice clips are kept for 7 days, or until you or the other person deletes them, and health summaries and care alerts for 30 days. Distance sharing is off until you turn it on. Then the server keeps only your latest position, for at most 1 day, and shows the other person only the distance. Messages about leaving or being nearby are kept for 1 day. If you also turn on notices about workouts, your devices send the kind, length, end, and, if known, distance of a workout that just ended, and the other person is told once. The notice, and the number and times by which the server recognizes the workout, are kept for about 1 day. An answer to it stays in the conversation and names the kind of workout. Weight and cycle entries are private until you share them, and are kept until you delete them. Live video, live voice, and a shared screen pass through the server and are not stored, unless someone in the conversation records it. This needs the permission of everyone in the room, one for voice and one for video, and everyone sees a sign while Hugsper is open. Someone who shares the screen and swipes the sign away in another app no longer sees it, and the recording can go on. A video recording can include a shared screen with everything on it, and your voice while you use other apps. You can take each approval back in Settings. The server keeps what you allowed, when, and which text you answered, until you leave the room. When a recording is deleted, it remembers the number of that recording until the room is gone, so that it cannot come back. A recorded video call is kept until one of the two people deletes it, and so is a recorded conversation of live voice. A short voice in your circle is kept while it is there, and 7 days longer. Notifications through Apple carry your name and what kind of thing happened, also that you finished a workout or that there is a care alert, without words, pictures, places, or health readings. If you sign in with Apple, the server keeps the identifier Apple made for you and ends the sign-in when you delete your account. A server at home may be reached through Cloudflare. Apple, Cloudflare, and ntfy may process data outside the European Union. If you turn on notifications through ntfy, that service (ntfy.sh, unless the server names another) carries short messages about what happened. They contain no names, words, or places, except for care alerts: if you share health data and the other person asked to be told about a limit, that message says your name, the reading, and the limit. Pictures, videos, and chat messages are kept until you or the other person deletes them. Feelings and similar small signs stay until you delete your account or the room ends. The server makes a backup once a day and usually keeps seven, so something deleted can stay there for about 7 days longer. Notes, lists, reminders, sticky notes, drawings, and recorded notification sounds are kept until someone in your room deletes them. Stickers and GIFs, with their sounds, are kept as long as one of you has them among the own stickers or they are in a message, picture, drawing, or circle of your room, and at most a day longer. If you spoke words with a sticker, the other person can keep it with your words as its sound, also after the message is deleted. It goes when nobody keeps it any more, or when you delete your account. The server encrypts messages, pictures, sounds, drawings, notes, daily health summaries, weight, period days, and positions before it writes them to its disk. Names, times, settings, the last live heart rate, and the limits and readings of care alerts are not encrypted. Whoever runs the server holds the key and could read it. You can export a part of your data and delete your account from Settings. For anything else, such as correcting data, ask whoever runs the server. Deleting your account also deletes what you sent, your lines in shared drawings and sticky notes, and everything that is kept only for you. Shared notes stay for the other person, without your name. A room and everything in it is deleted when nobody is in it any more." + (isSold ? " This server is paid for by subscription. It keeps what was bought, until when it lasts, and the number Apple gave it, but no payment details: those stay with Apple." : ""),
    });
    return true;
  }

  return false;
}

export function shownClip(clip) {
  return { id: clip.id, roomId: clip.room_id, authorId: clip.author_id, authorName: clip.display_name, durationMs: clip.duration_ms, createdAt: clip.created_at, kind: clip.kind, revision: clip.revision ?? null };
}

function publicReminder(db, row) {
  const assignee = row.assignee_id
    ? db.prepare("SELECT display_name FROM users WHERE id = ?").get(row.assignee_id)
    : null;
  return {
    id: row.id,
    roomId: row.room_id,
    createdBy: row.created_by,
    title: row.title,
    dueAt: row.due_at,
    status: row.status,
    snoozeUntil: row.snooze_until,
    updatedAt: row.updated_at,
    assigneeId: row.assignee_id || null,
    assigneeName: assignee?.display_name || null,
    repeat: row.repeat ? JSON.parse(row.repeat) : null,
    upcoming: upcoming(row),
  };
}

function series(row) {
  return { anchor: row.anchor_at, repeat: JSON.parse(row.repeat), timeZone: row.time_zone || "UTC" };
}

/** The due time and the next few after it. Devices plan their notifications from these. */
function upcoming(row) {
  const times = [row.due_at];
  while (row.repeat && times.length < 6) times.push(nextTime(series(row), times.at(-1)));
  return times;
}

/** Column values for a new or changed due time, in the order the statements use. */
function firstTime(dueAt, repeat, timeZone, updatedAt, assigneeId) {
  const zone = validTimeZone(timeZone);
  // "Weekdays only" that starts on a weekend waits for Monday.
  const first = repeat ? nextTime({ anchor: dueAt, repeat, timeZone: zone }, Math.floor(dueAt / 1000) * 1000 - 1) : dueAt;
  return { dueAt: first, updatedAt, assigneeId, repeat: repeat && JSON.stringify(repeat), anchor: first, zone };
}

/** After someone left a room or was removed: nothing goes on there for them, and nobody keeps what the two shared. */
export function partFrom({ db, state, calls }, roomId, userId) {
  calls.remove(roomId, userId);
  state.live.get(roomId)?.participants.delete(userId);
  forgetStrangers(db);
}

/** Ends live voice for a device whose app is no longer open, or is open in the room `except`. */
export function endLiveFor(state, userId, device, appendEvent, except = null) {
  for (const [roomId, live] of state.live) {
    if (roomId === except) continue;
    if (live.participants.get(userId)?.device !== device) continue;
    live.participants.delete(userId);
    appendEvent(roomId, userId, "live.left", { userId });
  }
}

/** The connection of a device broke off. The person stays in the conversation, but does not keep a new one from ringing. */
export function awayFromLive(state, userId, device) {
  for (const live of state.live.values()) {
    const participant = live.participants.get(userId);
    if (participant?.device === device) participant.away = true;
  }
}

/** An app that closed without saying goodbye does not stay live. */
export function endSilentLive(state, isSilent, appendEvent) {
  for (const live of state.live.values()) {
    for (const person of [...live.participants.values()]) if (isSilent(person)) endLiveFor(state, person.userId, person.device, appendEvent);
  }
}

function publicLive(live) {
  return { participants: [...live.participants.values()].map(({ seenAt, away, ...shown }) => shown) };
}

export function grantedMetrics(db, ownerId, partnerId) {
  const rows = db.prepare(`
    SELECT metric FROM health_consents
    WHERE owner_id = ? AND partner_id = ? AND granted = 1
  `).all(ownerId, partnerId);
  return new Set(rows.map((row) => row.metric));
}
