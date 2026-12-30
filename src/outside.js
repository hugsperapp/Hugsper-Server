import { randomBytes } from "node:crypto";
import { readJson, send, sendError } from "./http.js";
import { quietText } from "./quiet.js";

/**
 * Each person's own address at a notification service (see `alerts.js`), for news while the app is closed (see `news.js`).
 * The path and the name of the table are from an earlier version. Installed apps use this path, so it stays.
 */
export function createOutside({ db, allow, alerts }) {
  const find = (userId) => db.prepare("SELECT * FROM sos_outside WHERE user_id = ?").get(userId);

  function shown(userId) {
    const row = find(userId);
    return { server: alerts.server(), topic: row?.topic ?? null, everything: Boolean(row?.everything ?? 1), heard: Boolean(row?.heard) };
  }

  /** Whether the person wants news, whether a test arrived, and when it has to be quiet. */
  function change(userId, { everything, heard, quiet }) {
    if (typeof everything === "boolean") db.prepare("UPDATE sos_outside SET everything = ? WHERE user_id = ?").run(everything ? 1 : 0, userId);
    if (typeof heard === "boolean") db.prepare("UPDATE sos_outside SET heard = ? WHERE user_id = ?").run(heard ? 1 : 0, userId);
    if (quiet === undefined) return;
    db.prepare("UPDATE sos_outside SET quiet = ? WHERE user_id = ?").run(quietText(quiet), userId);
  }

  return async function handle({ req, res, method, path, user }) {
    const topic = () => find(user.id)?.topic;
    if (path === "/v1/safety/outside/test") {
      if (method !== "POST" || !topic()) return false;
      if (!allow(`outside:${user.id}`, { windowMs: 60_000, max: 5 })) {
        sendError(res, 429, "rate_limited", "Wait a minute and try again.");
        return true;
      }
      send(res, 200, { ok: await alerts.tell(topic(), { text: "This is how news arrives, also while Hugsper is closed.", page: "us", urgent: true }) });
      return true;
    }
    if (path !== "/v1/safety/outside") return false;
    // Hard to guess, because whoever knows the name can listen.
    if (method === "POST" && !topic()) db.prepare("INSERT INTO sos_outside (user_id, topic) VALUES (?, ?)").run(user.id, `sb${randomBytes(16).toString("hex")}`);
    else if (method === "DELETE") db.prepare("DELETE FROM sos_outside WHERE user_id = ?").run(user.id);
    else if (method === "PATCH") change(user.id, await readJson(req));
    else if (method !== "GET" && method !== "POST") return false;
    send(res, 200, shown(user.id));
    return true;
  };
}
