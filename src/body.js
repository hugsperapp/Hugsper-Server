import { readJson, send, sendError } from "./http.js";

const KINDS = {
  /** In kilograms. */
  weight: (value) => value >= 20 && value <= 400,
  /** One entry for each day of a period. */
  period: (value) => value === 1,
};
/** The switch that shares each kind. */
const METRICS = { weight: "weight", period: "cycle" };

/** Body weight and cycle, one entry a day. Private, until its owner shares it with one person. */
export function createBody({ db, now, grantedMetrics, blockedEitherWay, sharedRoom, publishTo }) {
  function rights(ownerId, viewerId) {
    if (ownerId === viewerId) return { see: new Set(Object.keys(KINDS)), add: new Set(Object.keys(KINDS)) };
    if (!sharedRoom(ownerId, viewerId) || blockedEitherWay(ownerId, viewerId)) return { see: new Set(), add: new Set() };
    const granted = grantedMetrics(ownerId, viewerId);
    return {
      see: new Set(Object.keys(KINDS).filter((kind) => granted.has(METRICS[kind]))),
      // Someone can let their partner keep the cycle for them. Weight is only ever entered by its owner.
      add: new Set(granted.has("cycle") && granted.has("cycleEdit") ? ["period"] : []),
    };
  }

  function isValid(entry) {
    const day = String(entry?.day || "");
    const at = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
    // A day can begin up to 14 hours before it does in UTC.
    return Object.hasOwn(KINDS, entry?.kind) && !Number.isNaN(at) && at <= now() + 14 * 60 * 60_000
      && (entry.value == null || KINDS[entry.kind](Number(entry.value)));
  }

  async function handle({ req, res, method, path, url, user }) {
    if (path !== "/v1/body") return false;
    if (method === "GET") {
      const ownerId = url.searchParams.get("ownerId") || user.id;
      const { see, add } = rights(ownerId, user.id);
      const rows = db.prepare("SELECT kind, day, value FROM body_log WHERE owner_id = ? ORDER BY day").all(ownerId);
      send(res, 200, {
        entries: rows.filter((row) => see.has(row.kind)).map(({ kind, day, value }) => ({ kind, day, value: Number(value) })),
        shared: [...see], canAdd: [...add],
      });
      return true;
    }
    if (method === "PUT") {
      const body = await readJson(req);
      const ownerId = String(body.ownerId || user.id);
      // One entry, or many at once when an iPhone brings in what the Health app has.
      const entries = Array.isArray(body.entries) ? body.entries.slice(0, 1000) : [body];
      if (!entries.length || !entries.every(isValid)) {
        sendError(res, 400, "invalid_entry", "Choose a day that is not in the future, and a sensible value.");
        return true;
      }
      const { add } = rights(ownerId, user.id);
      if (!entries.every((entry) => add.has(entry.kind))) {
        sendError(res, 403, "consent_required", "They have not allowed you to change this.");
        return true;
      }
      for (const { kind, day, value } of entries) {
        if (value == null) {
          db.prepare("DELETE FROM body_log WHERE owner_id = ? AND kind = ? AND day = ?").run(ownerId, kind, day);
          continue;
        }
        db.prepare(`
          INSERT INTO body_log (owner_id, kind, day, value, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(owner_id, kind, day) DO UPDATE SET value = excluded.value, added_by = excluded.added_by, added_at = excluded.added_at
        `).run(ownerId, kind, day, db.seal(String(Number(value))), user.id, now());
      }
      const metrics = [...new Set(entries.map((entry) => METRICS[entry.kind]))];
      // Whoever sees this owner's entries looks again, and so does the owner when someone else changed them.
      const partners = metrics.flatMap((metric) => db.prepare("SELECT DISTINCT partner_id FROM health_consents WHERE owner_id = ? AND metric = ? AND granted = 1").all(ownerId, metric));
      for (const id of new Set([...partners.map((row) => row.partner_id), ownerId])) {
        const roomId = id === ownerId ? sharedRoom(ownerId, user.id) : sharedRoom(ownerId, id);
        if (id !== user.id && roomId && !blockedEitherWay(ownerId, id)) publishTo(roomId, user.id, id, "health");
      }
      send(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  return { handle };
}
