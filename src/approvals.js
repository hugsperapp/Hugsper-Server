import { readJson, send, sendError } from "./http.js";

const KINDS = ["voice", "video"];
const NONE = { answered: false, allowed: false };

/**
 * Who allows what to be recorded in a room. There are two approvals, `voice` and `video`, and `video` says whether the person's
 * shared screen belongs to it. Each is kept with its time and the version of the question. Nothing is allowed until it is answered.
 *
 * Earlier apps know one question for everything and never a shared screen. Their answers stay in `recording_consents`, at
 * `/recording`, and the new ones are in `recording_approvals`, at `/recording/approvals`. The two are never mixed:
 *
 * - A yes to the earlier question never becomes one of the new approvals. It only counts for someone who still has an earlier app,
 *   and then never for a shared screen. A new app says so (`DELETE`) when it finds one of its own, and asks again.
 * - A no always counts for everything, whichever app says it.
 */
export function createApprovals({ db, now }) {
  const earlier = (roomId, userId) => db.prepare("SELECT allowed, version, updated_at AS updatedAt, replaced_at AS replacedAt FROM recording_consents WHERE room_id = ? AND user_id = ?").get(roomId, userId);
  const rowsOf = (roomId, userId) => Object.fromEntries(db.prepare("SELECT kind, allowed, screen, version, updated_at AS updatedAt FROM recording_approvals WHERE room_id = ? AND user_id = ?").all(roomId, userId).map((row) => [row.kind, row]));
  const peopleIn = (roomId) => db.prepare("SELECT user_id AS userId FROM memberships WHERE room_id = ? ORDER BY joined_at").all(roomId).map((row) => row.userId);

  /** One person's approvals, as a new app reads them. `earlier: true` is a yes to the earlier question. */
  function approvalsOf(roomId, userId) {
    const rows = rowsOf(roomId, userId), old = earlier(roomId, userId), hasNew = Object.keys(rows).length > 0;
    return Object.fromEntries(KINDS.map((kind) => {
      const row = rows[kind];
      if (row) return [kind, { answered: true, allowed: row.allowed === 1, screen: kind === "video" ? row.allowed === 1 && row.screen === 1 : undefined, version: row.version, updatedAt: row.updatedAt }];
      if (!old || (old.allowed === 1 && (hasNew || old.replacedAt != null))) return [kind, NONE];
      return [kind, { answered: true, allowed: old.allowed === 1, version: old.version, updatedAt: old.updatedAt, earlier: old.allowed === 1 || undefined }];
    }));
  }

  /** One person's answer to the earlier question, as an earlier app reads it. It stands for voice and video together. */
  function consentOf(roomId, userId) {
    const rows = Object.values(rowsOf(roomId, userId)), old = earlier(roomId, userId);
    const no = rows.filter((row) => row.allowed !== 1).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (no && !(old && old.allowed === 1 && old.updatedAt > no.updatedAt)) return { answered: true, allowed: false, version: no.version, updatedAt: no.updatedAt };
    if (!no && rows.length === KINDS.length) {
      const [first] = rows.sort((a, b) => (a.version < b.version ? -1 : 1));
      return { answered: true, allowed: true, version: first.version, updatedAt: Math.max(...rows.map((row) => row.updatedAt)) };
    }
    if (!old || old.replacedAt != null) return { ...NONE, version: null, updatedAt: null };
    return { answered: true, allowed: old.allowed === 1, version: old.version, updatedAt: old.updatedAt };
  }

  const approvals = (roomId) => peopleIn(roomId).map((userId) => ({ userId, ...approvalsOf(roomId, userId) }));
  const consents = (roomId) => peopleIn(roomId).map((userId) => ({ userId, ...consentOf(roomId, userId) }));

  /** Whether this person may record this kind now. An earlier app needs what it knows: the yes of both to everything. */
  function mayRecord(roomId, userId, kind, isNew) {
    if (!isNew) return consents(roomId).every((person) => person.allowed);
    return approvals(roomId).every((person) => person[kind].allowed && !(person.userId === userId && person[kind].earlier));
  }

  /** The answer of an earlier app. Its no takes back the new approvals too, and its yes leaves them as they are. */
  function answerEarlier(roomId, userId, allowed, version) {
    db.prepare(`
      INSERT INTO recording_consents (room_id, user_id, allowed, version, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (room_id, user_id) DO UPDATE SET allowed = excluded.allowed, version = excluded.version, updated_at = excluded.updated_at, replaced_at = NULL
    `).run(roomId, userId, allowed ? 1 : 0, version, now());
    if (!allowed) db.prepare("UPDATE recording_approvals SET allowed = 0, screen = 0, updated_at = ? WHERE room_id = ? AND user_id = ? AND allowed = 1").run(now(), roomId, userId);
  }

  async function handle({ req, res, method, roomId, user, tell }) {
    if (method === "PUT") {
      const { kind, allowed, screen, version } = await readJson(req);
      const isScreen = kind === "screen";
      // The screen alone can only be taken back. A yes to it belongs to the question about video.
      const isValid = isScreen ? allowed === false : KINDS.includes(kind) && typeof allowed === "boolean" && typeof version === "string" && version && version.length <= 32 && (screen === undefined || typeof screen === "boolean");
      if (!isValid) {
        sendError(res, 400, "invalid_recording", "Say what may be recorded, yes or no, and to which text.");
        return true;
      }
      if (isScreen) db.prepare("UPDATE recording_approvals SET screen = 0, updated_at = ? WHERE room_id = ? AND user_id = ? AND kind = 'video' AND screen = 1").run(now(), roomId, user.id);
      else db.prepare(`
        INSERT INTO recording_approvals (room_id, user_id, kind, allowed, screen, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (room_id, user_id, kind) DO UPDATE SET allowed = excluded.allowed, screen = excluded.screen, version = excluded.version, updated_at = excluded.updated_at
      `).run(roomId, user.id, kind, allowed ? 1 : 0, kind === "video" && allowed && screen === true ? 1 : 0, version, now());
      tell(isScreen ? "video" : kind);
    } else if (method === "DELETE") {
      // Kept with its time, because recordings may have been made with it.
      const { changes } = db.prepare("UPDATE recording_consents SET replaced_at = ? WHERE room_id = ? AND user_id = ? AND allowed = 1 AND replaced_at IS NULL").run(now(), roomId, user.id);
      if (changes) for (const kind of KINDS) tell(kind);
    } else if (method !== "GET") return false;
    send(res, 200, { people: approvals(roomId) });
    return true;
  }

  return { handle, consents, mayRecord, answerEarlier };
}
