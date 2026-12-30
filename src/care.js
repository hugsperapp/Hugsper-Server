import { readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";

const MINUTE = 60_000;

/** What can be watched. Telling a partner needs the subject's consent to one of `metrics`. */
export const careKinds = {
  heartHigh: { min: 80, max: 200, metrics: ["heartRate", "liveHeartRate"], gapMs: 15 * MINUTE, hit: (reading, value) => reading > value },
  heartLow: { min: 35, max: 70, metrics: ["heartRate", "liveHeartRate"], gapMs: 15 * MINUTE, hit: (reading, value) => reading < value },
  still: { min: 30, max: 480, metrics: ["sit"], gapMs: 60 * MINUTE, hit: (reading, value) => reading >= value },
  steps: { min: 1_000, max: 50_000, metrics: ["steps"], daily: true, hit: (reading, value) => reading >= value },
};

/** Follows the name of the person it is about. The person who gets this chose the limit. */
export function careNews(name, { kind, reading, value }) {
  const time = (minutes) => {
    const total = Math.round(minutes);
    if (total < 60) return `${total} min`;
    return total % 60 ? `${Math.floor(total / 60)} h ${total % 60} min` : `${total / 60} h`;
  };
  const count = (number) => Math.round(number).toLocaleString("en-US");
  if (kind === "heartHigh") return { title: "High heart rate", body: `${name}’s heart rate is ${count(reading)} bpm. Your limit is ${count(value)}.` };
  if (kind === "heartLow") return { title: "Low heart rate", body: `${name}’s heart rate is ${count(reading)} bpm. Your limit is ${count(value)}.` };
  if (kind === "still") return { title: "Sitting still", body: `${name} has been still for ${time(reading)}. Your limit is ${time(value)}.` };
  return { title: "Step goal reached", body: `${name} reached ${count(reading)} steps. The goal is ${count(value)}.` };
}

/** An alert is in the event log too, with its reading. It goes there when the alert itself is gone: after a permission was taken back, a room ended, or time passed. */
export function forgetCareEvents(db) {
  const since = db.prepare("SELECT min(created_at) AS at FROM care_alerts WHERE user_id = ? AND subject_id = ? AND kind = ?");
  for (const event of db.prepare("SELECT revision, actor_id, payload, created_at FROM events WHERE type = 'care.alert'").all()) {
    const { to, kind } = JSON.parse(event.payload);
    if (event.created_at >= (since.get(to ?? null, event.actor_id, kind ?? null)?.at ?? Infinity)) continue;
    db.prepare("DELETE FROM events WHERE revision = ?").run(event.revision);
  }
}

export function createCare({ db, now, grantedMetrics, blockedEitherWay, sharedRoom, appendEvent }) {
  const allowed = (kind, subjectId, viewerId) => subjectId === viewerId
    || (!blockedEitherWay(subjectId, viewerId) && careKinds[kind].metrics.some((metric) => grantedMetrics(subjectId, viewerId).has(metric)));

  /** Records an alert unless this rule spoke up a short while ago. */
  function claim(rule, reading, day) {
    const kind = careKinds[rule.kind];
    const last = db.prepare("SELECT created_at, day FROM care_alerts WHERE user_id = ? AND subject_id = ? AND kind = ? ORDER BY created_at DESC")
      .get(rule.user_id, rule.subject_id, rule.kind);
    if (last && (kind.daily ? last.day === day : now() - last.created_at < kind.gapMs)) return false;
    db.prepare("INSERT INTO care_alerts (id, user_id, subject_id, kind, reading, day, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id(), rule.user_id, rule.subject_id, rule.kind, reading, day, now());
    return true;
  }

  function rulesFor(userId, subjectId) {
    return db.prepare("SELECT * FROM care_rules WHERE user_id = ? AND subject_id = ?").all(userId, subjectId);
  }

  /** Compares new readings of one person with what their partner asked to be told about. */
  function check(subjectId, partnerId, readings, day) {
    for (const rule of rulesFor(partnerId, subjectId)) {
      const reading = readings[rule.kind];
      if (!rule.enabled || !Number.isFinite(reading) || !careKinds[rule.kind].hit(reading, rule.value)) continue;
      const roomId = sharedRoom(subjectId, partnerId);
      if (!roomId || !allowed(rule.kind, subjectId, partnerId) || !claim(rule, reading, day)) continue;
      appendEvent(roomId, subjectId, "care.alert", { to: partnerId, kind: rule.kind, reading, value: rule.value });
    }
  }

  const publicRule = (rule) => ({ subjectId: rule.subject_id, kind: rule.kind, value: rule.value, enabled: Boolean(rule.enabled) });

  async function handle({ req, res, method, path, url, user }) {
    if (method === "GET" && path === "/v1/care") {
      const partnerId = url.searchParams.get("partnerId") || "";
      const partner = partnerId && sharedRoom(user.id, partnerId) && !blockedEitherWay(user.id, partnerId) ? partnerId : null;
      const alerts = db.prepare("SELECT * FROM care_alerts WHERE user_id = ? ORDER BY created_at DESC LIMIT 30").all(user.id)
        
        // Only the person who was asked about. Another room is not the place for theirs.
        .filter((alert) => alert.subject_id === user.id || (alert.subject_id === partner && allowed(alert.kind, partner, user.id)));
      send(res, 200, {
        rules: [...rulesFor(user.id, user.id), ...(partner ? rulesFor(user.id, partner) : [])].map(publicRule),
        // Nobody is watched without being able to see it.
        aboutMe: partner ? rulesFor(partner, user.id).filter((rule) => rule.enabled && allowed(rule.kind, user.id, partner)).map(publicRule) : [],
        available: partner ? Object.keys(careKinds).filter((kind) => allowed(kind, partner, user.id)) : [],
        alerts: alerts.map((alert) => ({ id: alert.id, subjectId: alert.subject_id, kind: alert.kind, reading: alert.reading, createdAt: alert.created_at })),
      });
      return true;
    }

    if (method === "PUT" && path === "/v1/care") {
      const body = await readJson(req);
      const subjectId = String(body.subjectId || "");
      const kind = Object.hasOwn(careKinds, body.kind) ? careKinds[body.kind] : null;
      const value = Number(body.value);
      if (!kind || !Number.isFinite(value)) {
        sendError(res, 400, "invalid_care", "Choose what to watch and a limit.");
        return true;
      }
      if (subjectId !== user.id && !sharedRoom(user.id, subjectId)) {
        sendError(res, 403, "not_partners", "This needs a shared room.");
        return true;
      }
      if (body.enabled && !allowed(body.kind, subjectId, user.id)) {
        sendError(res, 403, "consent_required", "They do not share this with you yet.");
        return true;
      }
      db.prepare(`
        INSERT INTO care_rules (user_id, subject_id, kind, value, enabled) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id, subject_id, kind) DO UPDATE SET value = excluded.value, enabled = excluded.enabled
      `).run(user.id, subjectId, body.kind, Math.min(kind.max, Math.max(kind.min, value)), body.enabled ? 1 : 0);
      send(res, 200, { ok: true });
      return true;
    }

    // A device compares its owner's own readings itself. This only keeps iPhone and watch from both speaking up.
    if (method === "POST" && path === "/v1/care/alerts") {
      const body = await readJson(req);
      const reading = Number(body.reading);
      const rule = rulesFor(user.id, user.id).find((item) => item.kind === body.kind && item.enabled);
      const hit = rule && Number.isFinite(reading) && careKinds[rule.kind].hit(reading, rule.value);
      send(res, 200, { alert: Boolean(hit && claim(rule, reading, String(body.day || "").slice(0, 10))) });
      return true;
    }
    return false;
  }

  /** After sharing ends, the other person also loses what they were told. */
  function forget(subjectId, viewerId) {
    for (const kind of Object.keys(careKinds)) {
      if (!allowed(kind, subjectId, viewerId)) {
        db.prepare("DELETE FROM care_alerts WHERE user_id = ? AND subject_id = ? AND kind = ?").run(viewerId, subjectId, kind);
        db.prepare("UPDATE care_rules SET enabled = 0 WHERE user_id = ? AND subject_id = ? AND kind = ?").run(viewerId, subjectId, kind);
      }
    }
    forgetCareEvents(db);
  }

  return { check, handle, forget };
}
