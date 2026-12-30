import { readJson, send, sendError } from "./http.js";

/** The three colours a palette is made of. The apps work out all others from them. */
const PARTS = ["you", "them", "sky"];

function readPalette(value) {
  if (!value || !PARTS.every((part) => Number.isInteger(value[part]) && value[part] >= 0 && value[part] <= 0xffffff)) return null;
  return Object.fromEntries(PARTS.map((part) => [part, value[part]]));
}

/** Each person's own colours, the same on all their devices, and the last ones someone sent them. */
export function createPalettes({ db, now, canSendToRoom, blockedEitherWay, requireMember, appendEvent }) {
  const find = (userId) => db.prepare("SELECT * FROM palettes WHERE user_id = ?").get(userId);

  function answer(res, userId) {
    const row = find(userId);
    const offered = row?.offer && !blockedEitherWay(userId, row.offer_by);
    send(res, 200, {
      palette: row?.palette ? JSON.parse(row.palette) : null,
      offer: offered ? { from: row.offer_by, palette: JSON.parse(row.offer), at: row.offer_at } : null,
    });
    return true;
  }

  async function handle({ req, res, method, path, user }) {
    if (path === "/v1/palette" && method === "GET") return answer(res, user.id);
    if (path === "/v1/palette" && method === "PUT") {
      const palette = readPalette((await readJson(req)).palette);
      if (!palette) {
        sendError(res, 400, "invalid_palette", "These colors cannot be used.");
        return true;
      }
      db.prepare("INSERT INTO palettes (user_id, palette) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET palette = excluded.palette")
        .run(user.id, JSON.stringify(palette));
      return answer(res, user.id);
    }
    if (path === "/v1/palette/offer" && method === "DELETE") {
      db.prepare("UPDATE palettes SET offer = NULL, offer_by = NULL, offer_at = NULL WHERE user_id = ?").run(user.id);
      send(res, 200, { ok: true });
      return true;
    }
    const share = path.match(/^\/v1\/rooms\/([^/]+)\/palette$/);
    if (share && method === "POST") {
      const roomId = share[1];
      if (!requireMember(res, roomId, user.id)) return true;
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      const palette = readPalette((await readJson(req)).palette);
      if (!palette) {
        sendError(res, 400, "invalid_palette", "These colors cannot be used.");
        return true;
      }
      const others = db.prepare("SELECT user_id FROM memberships WHERE room_id = ? AND user_id <> ?").all(roomId, user.id);
      for (const { user_id: id } of others) {
        if (blockedEitherWay(user.id, id)) continue;
        db.prepare(`
          INSERT INTO palettes (user_id, offer, offer_by, offer_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (user_id) DO UPDATE SET offer = excluded.offer, offer_by = excluded.offer_by, offer_at = excluded.offer_at
        `).run(id, JSON.stringify(palette), user.id, now());
      }
      appendEvent(roomId, user.id, "palette.sent", {});
      send(res, 201, { ok: true });
      return true;
    }
    return false;
  }

  return { handle };
}
