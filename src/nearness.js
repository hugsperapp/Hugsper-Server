import { readJson, send, sendError } from "./http.js";

const MINUTE = 60_000;

export const nearness = {
  /** Two borders, so standing near one of them does not repeat the messages. */
  nearMeters: 200,
  apartMeters: 300,
  /** People who go out together report at different moments, so leaving is only said after a wait. */
  settleMs: 4 * MINUTE,
  /** After moving, a person may be on their way for this long. */
  movingMs: 15 * MINUTE,
  /** Fast enough for a car on a motorway, in metres per second. */
  topSpeed: 40,
  /** An older position says nothing about now. */
  freshMs: 3 * 60 * MINUTE,
  /** Less exact positions are not used. */
  worstAccuracy: 500,
};

export function metersBetween(a, b) {
  const rad = (degrees) => (degrees * Math.PI) / 180;
  const h = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2
    + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Coarse on purpose: it should not help to work out an address. */
function rounded(meters) {
  const step = meters < 1000 ? 50 : meters < 10_000 ? 100 : 1000;
  return Math.max(50, Math.round(meters / step) * step);
}

/** How far two people are from each other. Only the latest position is kept, and it never leaves the server. */
export function createNearness({ db, now, blockedEitherWay, sharedRoom, appendEvent, publishTo, allow }) {
  const placeOf = (userId) => {
    const row = db.prepare("SELECT * FROM places WHERE user_id = ?").get(userId);
    return row && { ...row, latitude: Number(row.latitude), longitude: Number(row.longitude) };
  };
  const pair = (a, b) => (a < b ? [a, b] : [b, a]);
  const stateOf = (a, b) => db.prepare("SELECT * FROM nearness WHERE a_id = ? AND b_id = ?").get(...pair(a, b));

  function saveState(a, b, together, apartSince = null) {
    db.prepare(`
      INSERT INTO nearness (a_id, b_id, together, apart_since) VALUES (?, ?, ?, ?)
      ON CONFLICT (a_id, b_id) DO UPDATE SET together = excluded.together, apart_since = excluded.apart_since
    `).run(...pair(a, b), together ? 1 : 0, apartSince);
  }

  const chose = (ownerId, partnerId) => Boolean(db.prepare("SELECT 1 FROM place_shares WHERE owner_id = ? AND partner_id = ?").get(ownerId, partnerId));

  /** Someone who appears offline does not give away where they are either. */
  function shares(ownerId, partnerId) {
    if (!chose(ownerId, partnerId) || blockedEitherWay(ownerId, partnerId) || !sharedRoom(ownerId, partnerId)) return false;
    return db.prepare("SELECT availability FROM users WHERE id = ?").get(ownerId)?.availability !== "hidden";
  }

  /** Both positions, if both people share and both are recent. */
  function both(a, b) {
    if (!shares(a, b) || !shares(b, a)) return null;
    const places = [placeOf(a), placeOf(b)];
    return places.every((place) => place && now() - place.at < nearness.freshMs) ? places : null;
  }

  function view(viewerId, otherId) {
    const answer = { mine: chose(viewerId, otherId), theirs: shares(otherId, viewerId) };
    const places = both(viewerId, otherId);
    if (!places) return answer;
    const meters = metersBetween(...places);
    const state = stateOf(viewerId, otherId);
    return {
      ...answer,
      together: state ? Boolean(state.together) : meters <= nearness.nearMeters,
      meters: rounded(meters),
      at: Math.min(places[0].at, places[1].at),
    };
  }

  function evaluate(a, b) {
    const places = both(a, b);
    if (!places) return;
    const [older, newer] = places[0].at <= places[1].at ? places : [places[1], places[0]];
    const meters = metersBetween(older, newer);
    const blur = older.accuracy + newer.accuracy;
    const isMoving = (place) => now() - place.moved_at < nearness.movingMs;
    // The one who was heard from longer ago may have travelled since.
    const gap = isMoving(older) ? newer.at - older.at : 0;
    const isNear = meters <= nearness.nearMeters && blur <= 300 && gap <= 3 * MINUTE;
    const isApart = meters >= nearness.apartMeters && meters - blur - (gap / 1000) * nearness.topSpeed >= nearness.apartMeters / 2;
    const state = stateOf(a, b);
    if (!state) {
      // The first look only sets the scene.
      if (isNear || isApart) saveState(a, b, isNear);
      return;
    }
    const roomId = sharedRoom(a, b);
    if (state.together) {
      if (!isApart) {
        // Anything between the two borders counts as still together.
        if (state.apart_since && meters < nearness.apartMeters) saveState(a, b, true);
        return;
      }
      if (!state.apart_since) return saveState(a, b, true, now());
      if (now() - state.apart_since < nearness.settleMs) return;
      saveState(a, b, false);
      const movers = places.filter(isMoving);
      const latest = places[0].moved_at >= places[1].moved_at ? places[0] : places[1];
      for (const { user_id: mover } of movers.length ? movers : [latest]) {
        appendEvent(roomId, mover, "near.left", { to: mover === a ? b : a });
      }
    } else if (isNear) {
      saveState(a, b, true);
      appendEvent(roomId, a, "near.arrived", { to: b });
      appendEvent(roomId, b, "near.arrived", { to: a });
    }
  }

  /** Leaving is confirmed by time passing, not by another report. */
  function sweep() {
    for (const row of db.prepare("SELECT a_id, b_id FROM nearness WHERE together = 1").all()) evaluate(row.a_id, row.b_id);
  }

  function partnersOf(userId) {
    return db.prepare("SELECT partner_id FROM place_shares WHERE owner_id = ?").all(userId).map((row) => row.partner_id);
  }

  function tellBoth(a, b) {
    const roomId = sharedRoom(a, b);
    if (!roomId || blockedEitherWay(a, b)) return;
    publishTo(roomId, a, b, "nearness");
    publishTo(roomId, b, a, "nearness");
  }

  function report(userId, body) {
    const partners = partnersOf(userId);
    if (partners.length === 0) return { sharing: false };
    const old = placeOf(userId);
    if (body.still === true) {
      if (!old) return { sharing: true, known: false };
      db.prepare("UPDATE places SET at = ? WHERE user_id = ?").run(now(), userId);
    } else {
      const [latitude, longitude, accuracy] = [body.latitude, body.longitude, body.accuracy];
      if (![latitude, longitude, accuracy].every(Number.isFinite) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || accuracy < 0) return null;
      if (accuracy > nearness.worstAccuracy) return { sharing: true, known: Boolean(old) };
      const moved = old && metersBetween(old, { latitude, longitude }) > Math.max(100, old.accuracy, accuracy);
      db.prepare(`
        INSERT INTO places (user_id, latitude, longitude, accuracy, at, moved_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id) DO UPDATE SET latitude = excluded.latitude, longitude = excluded.longitude,
          accuracy = excluded.accuracy, at = excluded.at, moved_at = excluded.moved_at
      `).run(userId, db.seal(latitude), db.seal(longitude), accuracy, now(), moved ? now() : old?.moved_at ?? 0);
    }
    for (const partner of partners) {
      evaluate(userId, partner);
      if (shares(partner, userId)) tellBoth(userId, partner);
    }
    return { sharing: true, known: true };
  }

  async function handle({ req, res, method, path, user }) {
    if (method === "PUT" && path === "/v1/nearness/share") {
      const body = await readJson(req);
      const partnerId = String(body.partnerId || "");
      if (body.on === true) {
        if (!sharedRoom(user.id, partnerId) || blockedEitherWay(user.id, partnerId)) {
          sendError(res, 403, "not_allowed", "You can only share distance with someone in your room.");
          return true;
        }
        db.prepare("INSERT OR IGNORE INTO place_shares (owner_id, partner_id) VALUES (?, ?)").run(user.id, partnerId);
      } else {
        db.prepare("DELETE FROM place_shares WHERE owner_id = ? AND partner_id = ?").run(user.id, partnerId);
        db.prepare("DELETE FROM nearness WHERE a_id = ? AND b_id = ?").run(...pair(user.id, partnerId));
        if (partnersOf(user.id).length === 0) db.prepare("DELETE FROM places WHERE user_id = ?").run(user.id);
      }
      tellBoth(user.id, partnerId);
      send(res, 200, { ok: true });
      return true;
    }
    if (method === "POST" && path === "/v1/nearness") {
      if (!allow(`place:${user.id}`, { windowMs: MINUTE, max: 30 })) {
        sendError(res, 429, "rate_limited", "Too many positions. Try again shortly.");
        return true;
      }
      const answer = report(user.id, await readJson(req));
      if (answer) send(res, 200, answer);
      else sendError(res, 400, "invalid_position", "That position cannot be used.");
      return true;
    }
    return false;
  }

  return { handle, view, report, sweep };
}
