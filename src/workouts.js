import { readJson, send, sendError } from "./http.js";

const MINUTE = 60_000, HOUR = 60 * MINUTE;

export const workouts = {
  /** Shorter ones are mostly started by accident. */
  leastMinutes: 5,
  /**
   * A phone at home, or one that stays locked, may hear of a workout hours later. After six hours it is no news any more.
   * The same limit keeps an app that was just installed from telling a whole history.
   */
  newsMs: 6 * HOUR,
  /** Longer than `newsMs`, so nothing can be told again after it was forgotten here. */
  keepMs: 24 * HOUR,
};

/** Both switches: the notices are a part of sharing activity. `w` is the row of the notices. */
const BOTH = `
  SELECT w.partner_id, w.updated_at FROM health_consents w
  JOIN health_consents a ON a.owner_id = w.owner_id AND a.partner_id = w.partner_id AND a.metric = 'active' AND a.granted = 1
  WHERE w.metric = 'workouts' AND w.granted = 1 AND w.owner_id = ?`;

/** Notices go after a day, when the switch is turned off, and when the two are in no room together any more. */
export function forgetWorkouts(db, at = Date.now()) {
  db.prepare("DELETE FROM workout_notices WHERE told_at < ?").run(at - workouts.keepMs);
  const isIn = db.prepare("SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?");
  for (const event of db.prepare("SELECT revision, room_id, actor_id, payload, created_at FROM events WHERE type = 'workout.done'").all()) {
    const { to } = JSON.parse(event.payload);
    const isAllowed = db.prepare(`${BOTH} AND w.partner_id = ?`).get(event.actor_id, to ?? "");
    if (isAllowed && event.created_at >= at - workouts.keepMs && isIn.get(event.room_id, to) && isIn.get(event.room_id, event.actor_id)) continue;
    db.prepare("DELETE FROM events WHERE revision = ?").run(event.revision);
  }
  db.prepare("DELETE FROM events WHERE type = 'workout.removed' AND created_at < ?").run(at - workouts.keepMs);
}

/** What an app says about a workout, checked. Null when it is nothing to tell. */
function readWorkout(value, at) {
  const id = String(value?.id || "").toUpperCase(), kind = String(value?.kind || "");
  const [start, end, minutes, meters] = [value?.start, value?.end, value?.minutes, value?.meters];
  if (!/^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(id) || ![start, end, minutes].every(Number.isFinite)) return null;
  if (end < start || end > at + 10 * MINUTE || end < at - workouts.newsMs) return null;
  if (minutes < workouts.leastMinutes || minutes > 48 * 60) return null;
  return {
    id, start: Math.round(start), end: Math.round(end),
    // An app from later may know more kinds.
    kind: /^[a-z][A-Za-z]{1,23}$/.test(kind) ? kind : "other",
    minutes: Math.round(minutes),
    // Without a distance there is none. It is never told as zero.
    ...(Number.isFinite(meters) && meters >= 1 && meters < 2_000_000 ? { meters: Math.round(meters) } : {}),
  };
}

/** Tells one person, once, that the other has finished a workout. */
export function createWorkouts({ db, now, allow, blockedEitherWay, sharedRoom, appendEvent }) {
  const isMuted = (userId, otherId) => Boolean(db.prepare("SELECT 1 FROM workout_mutes WHERE user_id = ? AND muted_id = ?").get(userId, otherId));

  function tell(ownerId, workout, { partner_id: partnerId, updated_at: since }) {
    // What ended before the switch was turned on stays untold.
    if (workout.end < since) return;
    const roomId = sharedRoom(ownerId, partnerId);
    if (!roomId || blockedEitherWay(ownerId, partnerId)) return;
    if (db.prepare("SELECT 1 FROM workout_notices WHERE owner_id = ? AND partner_id = ? AND workout_id = ?").get(ownerId, partnerId, workout.id)) return;
    const keep = (revision) => db.prepare("INSERT INTO workout_notices (owner_id, partner_id, workout_id, revision, started_at, ended_at, told_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(ownerId, partnerId, workout.id, revision, workout.start, workout.end, now());
    // Nobody does two workouts at once. This is an edited one, or a second app that recorded the same.
    const same = db.prepare("SELECT revision FROM workout_notices WHERE owner_id = ? AND partner_id = ? AND started_at < ? AND ended_at > ? ORDER BY told_at DESC").get(ownerId, partnerId, workout.end, workout.start);
    if (same) return void keep(same.revision);
    // Someone who appears offline does not give away that they were out. It is not told later either.
    const isHidden = db.prepare("SELECT availability FROM users WHERE id = ?").get(ownerId)?.availability === "hidden";
    if (isHidden || isMuted(partnerId, ownerId)) return void keep(null);
    const { kind, minutes, meters, end } = workout;
    keep(appendEvent(roomId, ownerId, "workout.done", { to: partnerId, kind, minutes, ...(meters ? { meters } : {}), endedAt: end }).revision);
  }

  /** Deleted in Health. The row stays, so that the same one is not told again. */
  function takeBack(ownerId, workoutId) {
    for (const row of db.prepare("SELECT partner_id, revision FROM workout_notices WHERE owner_id = ? AND workout_id = ? AND revision IS NOT NULL").all(ownerId, workoutId)) {
      db.prepare("UPDATE workout_notices SET revision = NULL WHERE owner_id = ? AND partner_id = ? AND workout_id = ?").run(ownerId, row.partner_id, workoutId);
      // An edited workout is a new one in place of the old one, and the notice belongs to both.
      if (db.prepare("SELECT 1 FROM workout_notices WHERE owner_id = ? AND partner_id = ? AND revision = ?").get(ownerId, row.partner_id, row.revision)) continue;
      const event = db.prepare("SELECT room_id FROM events WHERE revision = ? AND type = 'workout.done'").get(row.revision);
      if (!event) continue;
      db.prepare("DELETE FROM events WHERE revision = ?").run(row.revision);
      appendEvent(event.room_id, ownerId, "workout.removed", { to: row.partner_id, revision: row.revision, removed: true });
    }
  }

  /** The kind of workout that an answer is about, when this person was told of it in this room. */
  function kindOf(roomId, userId, revision) {
    if (!Number.isSafeInteger(revision)) return null;
    const event = db.prepare("SELECT payload FROM events WHERE revision = ? AND room_id = ? AND type = 'workout.done'").get(revision, roomId);
    const payload = event && JSON.parse(event.payload);
    return payload?.to === userId ? payload.kind : null;
  }

  async function handle({ req, res, method, path, url, user }) {
    if (path !== "/v1/workouts") return false;
    if (method === "POST") {
      if (!allow(`workouts:${user.id}`, { windowMs: MINUTE, max: 30 })) {
        sendError(res, 429, "rate_limited", "Too many workouts. Try again shortly.");
        return true;
      }
      const body = await readJson(req);
      const list = (value) => (Array.isArray(value) ? value.slice(0, 20) : []);
      const partners = db.prepare(BOTH).all(user.id);
      // New ones first: an edited workout takes over the notice before the old one goes.
      const known = list(body.workouts).map((value) => readWorkout(value, now())).filter(Boolean).sort((a, b) => a.end - b.end);
      for (const workout of known) for (const partner of partners) tell(user.id, workout, partner);
      for (const id of list(body.deleted)) takeBack(user.id, String(id).toUpperCase());
      send(res, 200, { ok: true });
      return true;
    }
    const partnerId = String((method === "GET" ? url.searchParams.get("partnerId") : null) || "");
    if (method === "GET") {
      const together = sharedRoom(user.id, partnerId) && !blockedEitherWay(user.id, partnerId);
      send(res, 200, { tells: Boolean(together && db.prepare(`${BOTH} AND w.partner_id = ?`).get(partnerId, user.id)), muted: isMuted(user.id, partnerId) });
      return true;
    }
    if (method === "PUT") {
      const { partnerId: otherId, muted } = await readJson(req);
      if (!sharedRoom(user.id, String(otherId || ""))) {
        sendError(res, 403, "not_partners", "This needs a shared room.");
        return true;
      }
      db.prepare(muted ? "INSERT OR IGNORE INTO workout_mutes (user_id, muted_id) VALUES (?, ?)" : "DELETE FROM workout_mutes WHERE user_id = ? AND muted_id = ?").run(user.id, otherId);
      send(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  return { handle, kindOf };
}
