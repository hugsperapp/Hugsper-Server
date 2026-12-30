import { createApprovals } from "./approvals.js";
import { forgetFiles } from "./forget.js";
import { readJson, send, sendError } from "./http.js";

const WORDS = new Set(["ask", "show", "seen", "gone", "stop", "end", "saved"]);
const RATE = { windowMs: 60_000, max: 300 };
const ID = /^[0-9A-Za-z-]{1,64}$/;
const NAME = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * The one who records gives the recording its name, so that either person can discard it before it has arrived here.
 * Always in small letters: some disks do not tell them apart, and a name must never reach the file of another one.
 * Recordings from before this, which still wait on an iPhone, have capital letters. Null when it is no name.
 */
export const recordingName = (value) => typeof value === "string" && NAME.test(value.toLowerCase()) ? value.toLowerCase() : null;

/** Answers that an app keeps the recording after. After 409 (it is here already) and 410 (discarded) it deletes its own copy. */
export function refuseName(res, value) {
  // An app that sends no name knows neither the question nor the sign.
  if (value === undefined) sendError(res, 426, "update_required", "Update Hugsper to send this recording. It stays on this device until then.");
  else sendError(res, 400, "invalid_recording", "This is not the name of a recording.");
  return true;
}

/**
 * Recording live voice and live video. It needs the yes of everyone in the room, given once for each kind and kept with its time
 * and the version of the question (`approvals.js`). It is off until then, and leaving the room ends it.
 *
 * The rest are words that the devices tell each other, so that nobody misses a recording. They are passed on and not stored:
 * the one who records says `show` every second and `end` at the end, or `saved` when there is something to keep. A device answers
 * `seen` while the red sign is on its screen and `gone` when it is not. `stop` asks to end it, `ask` asks for the yes.
 * An app that knows the two approvals says `approvals: true` with every word, and the other one learns from it what it talks to.
 */
export function createRecording({ db, now, dataDir, requireMember, allow, publish, appendEvent, dropUpload }) {
  const approvals = createApprovals({ db, now });

  /** Remembered until the room goes, so that a late or repeated upload does not bring it back. */
  const discard = (roomId, name) => db.prepare("INSERT OR IGNORE INTO discarded_recordings (id, room_id, discarded_at) VALUES (?, ?, ?)").run(name, roomId, now());

  /** Someone chose not to keep it, perhaps before all of it was here. */
  const isDiscarded = (roomId, recordingId) => Boolean(db.prepare("SELECT 1 FROM discarded_recordings WHERE id = ? AND room_id = ?").get(recordingId, roomId));

  async function handle({ req, res, method, path, user }) {
    const match = path.match(/^\/v1\/rooms\/([^/]+)\/recording(?:\/([^/]+))?$/);
    if (!match) return false;
    const [, roomId, wanted] = match;
    if (!requireMember(res, roomId, user.id)) return true;

    if (wanted === "approvals") {
      return approvals.handle({ req, res, method, roomId, user, tell: (kind) => publish(roomId, user.id, "recording", { what: "consent", id: "consent", kind }) });
    }
    if (method === "DELETE" && wanted) {
      const recordingId = recordingName(wanted);
      if (!recordingId) return refuseName(res, wanted);
      if (!allow(`recording:${user.id}`, RATE)) {
        sendError(res, 429, "rate_limited", "Too many requests.");
        return true;
      }
      discard(roomId, recordingId);
      let kind = dropUpload(roomId, recordingId) ? "video" : "voice";
      // Only recordings of a conversation, never someone's own voice message or picture.
      if (db.prepare("SELECT 1 FROM voice_clips WHERE id = ? AND room_id = ? AND kind = 'conversation'").get(recordingId, roomId)) {
        forgetFiles(db, dataDir, "voice_clips", "id", recordingId);
        db.prepare("DELETE FROM voice_clips WHERE id = ?").run(recordingId);
        appendEvent(roomId, user.id, "voice.changed", { voiceId: recordingId, removed: true });
      }
      if (db.prepare("SELECT 1 FROM media WHERE id = ? AND room_id = ? AND type = 'video/mp4'").get(recordingId, roomId)) {
        forgetFiles(db, dataDir, "media", "id", recordingId);
        db.prepare("DELETE FROM media WHERE id = ?").run(recordingId);
        appendEvent(roomId, user.id, "media.changed", { mediaId: recordingId, removed: true });
        kind = "video";
      }
      publish(roomId, user.id, "recording", { what: "discard", id: recordingId, kind });
      send(res, 200, { ok: true });
      return true;
    }
    if (wanted) return false;

    if (method === "GET") {
      send(res, 200, { people: approvals.consents(roomId) });
      return true;
    }
    if (method === "PUT") {
      const { allowed, version } = await readJson(req);
      if (typeof allowed !== "boolean" || typeof version !== "string" || !version || version.length > 32) {
        sendError(res, 400, "invalid_recording", "Say yes or no, and to which text.");
        return true;
      }
      approvals.answerEarlier(roomId, user.id, allowed, version);
      publish(roomId, user.id, "recording", { what: "consent", id: "consent", kind: "voice" });
      send(res, 200, { people: approvals.consents(roomId) });
      return true;
    }
    if (method !== "POST") return false;

    const { what, id, kind, approvals: isNew } = await readJson(req);
    if (!WORDS.has(what) || typeof id !== "string" || !ID.test(id) || !["voice", "video"].includes(kind)) {
      sendError(res, 400, "invalid_recording", "This says nothing about a recording.");
      return true;
    }
    if (!allow(`recording:${user.id}`, RATE)) {
      sendError(res, 429, "rate_limited", "Too many requests.");
      return true;
    }
    if (what === "show" && !approvals.mayRecord(roomId, user.id, kind, isNew === true)) {
      sendError(res, 409, "not_allowed", "Everyone in the room has to allow recordings first.");
      return true;
    }
    publish(roomId, user.id, "recording", { what, id, kind, approvals: isNew === true || undefined });
    send(res, 202, { ok: true });
    return true;
  }

  return { handle, isDiscarded, discard };
}
