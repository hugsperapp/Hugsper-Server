import { readJson, send, sendError } from "./http.js";
import { readSigned } from "./storeSignature.js";

const DAY = 24 * 60 * 60 * 1000;
/** For so long after the end, people can still read and export everything. */
export const KEEP_MS = 30 * DAY;

/**
 * What always works, also without a subscription: signing in and out, one's own account, joining the room of someone who pays,
 * and everything that ends or takes back something. Whoever stops paying must still be able to leave, block, and delete.
 */
const FREE = [
  /^\/v1\/(auth|me|presence|blocks|devices)(\/|$)/, /^\/v1\/(terms|reports|voice-mutes|subscription|palette|care)$/,
  /^\/v1\/invites\//, /^\/v1\/(health\/consent|nearness\/share)$/,
  /^\/v1\/rooms\/[^/]+\/(leave|members\/remove|live\/leave|call\/leave|receipts|recording|recording\/approvals)$/,
];

/**
 * Subscriptions for a server that is paid for, bought in the App Store. Off by default: then nothing here answers, and
 * nothing is ever refused. One subscription covers one room, and with it both people in it.
 *
 * Only what was bought and until when is kept. Nothing is believed that Apple did not sign.
 */
export function createSubscriptions({ db, now, allow, needed = false, sandbox = false, bundles, products, read = readSigned }) {
  const environments = sandbox ? ["Production", "Sandbox"] : ["Production"];
  const isMember = (roomId, userId) => Boolean(db.prepare("SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?").get(roomId, userId));
  const isAlone = (roomId) => db.prepare("SELECT count(*) AS count FROM memberships WHERE room_id = ?").get(roomId).count < 2;

  /** `REFUNDED` and `EXPIRED` are final. In the grace period, Apple still tries to get the money, and everything goes on. */
  function stateOf(row) {
    if (row.revoked_at) return "refunded";
    if (row.ends_at > now()) return "active";
    return row.grace_until > now() ? "grace" : "expired";
  }
  const isOn = (row) => environments.includes(row.environment) && ["active", "grace"].includes(stateOf(row));
  const endOf = (row) => row.revoked_at ?? Math.max(row.ends_at, row.grace_until ?? 0);

  /** The subscriptions that count for a room: of someone who is in it, or who has deleted the account since. */
  function rowsOf(roomId) {
    return db.prepare("SELECT * FROM subscriptions WHERE room_id = ?").all(roomId).filter((row) => !row.user_id || isMember(roomId, row.user_id));
  }
  const covers = (roomId) => rowsOf(roomId).some(isOn);

  /**
   * Gives a subscription its room. It stays with the one it has, unless the person has left that or is alone in it:
   * then it goes along to `wanted`, the room that was just made or joined.
   */
  function settle(userId, wanted = null) {
    for (const row of db.prepare("SELECT * FROM subscriptions WHERE user_id = ?").all(userId)) {
      const keeps = row.room_id && isMember(row.room_id, userId) && !(wanted && wanted !== row.room_id && isAlone(row.room_id));
      if (keeps) continue;
      const open = db.prepare("SELECT room_id FROM memberships WHERE user_id = ? ORDER BY joined_at DESC").all(userId).map((one) => one.room_id);
      const next = [wanted, ...open].find((roomId) => roomId && isMember(roomId, userId) && !covers(roomId)) ?? (row.room_id && isMember(row.room_id, userId) ? row.room_id : null);
      if (next !== row.room_id) db.prepare("UPDATE subscriptions SET room_id = ? WHERE id = ?").run(next, row.id);
    }
  }

  /** What the app shows. Someone who does not pay sees the subscription of the room, too. */
  function statusFor(userId) {
    if (!needed) return { needed: false };
    settle(userId);
    const rooms = db.prepare("SELECT room_id FROM memberships WHERE user_id = ?").all(userId).flatMap((one) => rowsOf(one.room_id));
    const all = [...db.prepare("SELECT * FROM subscriptions WHERE user_id = ?").all(userId), ...rooms].filter((row) => environments.includes(row.environment));
    const best = all.sort((a, b) => isOn(b) - isOn(a) || endOf(b) - endOf(a))[0];
    if (!best) return { needed: true, active: false, state: "none" };
    return {
      needed: true, active: isOn(best), state: stateOf(best), until: endOf(best), product: best.product, renews: Boolean(best.renews),
      mine: best.user_id === userId, roomId: best.room_id, readableUntil: isOn(best) ? null : endOf(best) + KEEP_MS,
    };
  }

  /** True when this request needs a subscription and there is none. Reading is never refused. */
  function refuses({ method, path, user }) {
    if (!needed || ["GET", "HEAD", "DELETE"].includes(method) || FREE.some((pattern) => pattern.test(path))) return false;
    if (path === "/v1/rooms") {
      return !db.prepare("SELECT * FROM subscriptions WHERE user_id = ?").all(user.id)
        .some((row) => isOn(row) && (!row.room_id || !isMember(row.room_id, user.id) || isAlone(row.room_id)));
    }
    const roomId = path.match(/^\/v1\/rooms\/([^/]+)/)?.[1];
    if (roomId) return isMember(roomId, user.id) && !covers(roomId);
    // An address without a room, such as that of one note: any room that is paid for will do.
    return !db.prepare("SELECT room_id FROM memberships WHERE user_id = ?").all(user.id).some((one) => covers(one.room_id));
  }

  /** The content, if it is about our app and something we sell. `null` for a test purchase that does not count here. */
  function checked(signed) {
    const content = read(signed, { now: now() });
    if (!bundles.includes(content.bundleId)) throw new Error("This belongs to another app.");
    if (!products.includes(content.productId)) throw new Error("This is no subscription for this server.");
    if (!content.originalTransactionId || !(content.purchaseDate > 0) || !(content.expiresDate > 0)) throw new Error("This purchase is incomplete.");
    return environments.includes(content.environment) ? content : null;
  }

  /** A renewal carries no app. It counts only together with its purchase. */
  function renewalOf(signed, purchase) {
    if (!signed) return null;
    const content = read(signed, { now: now() });
    return content.originalTransactionId === purchase.originalTransactionId && content.environment === purchase.environment ? content : null;
  }

  const keyOf = (purchase) => `${purchase.environment}:${purchase.originalTransactionId}`;
  const find = (purchase) => db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(keyOf(purchase));

  /**
   * Writes down what is newer than what is known. News can arrive twice, late, or in the wrong order. A purchase from an
   * earlier period, even a refunded one, says nothing about the present one.
   */
  function keep(purchase, renewal, userId) {
    const id = keyOf(purchase), known = find(purchase);
    if (!known) {
      db.prepare("INSERT INTO subscriptions (id, user_id, product, environment, bought_at, signed_at, ends_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, userId, purchase.productId, purchase.environment, purchase.purchaseDate, purchase.signedDate, purchase.expiresDate, purchase.revocationDate ?? null);
    } else {
      const isNewer = purchase.purchaseDate > known.bought_at || (purchase.purchaseDate === known.bought_at && purchase.signedDate >= known.signed_at);
      if (isNewer) {
        db.prepare("UPDATE subscriptions SET product = ?, bought_at = ?, signed_at = ?, ends_at = ?, revoked_at = ? WHERE id = ?")
          .run(purchase.productId, purchase.purchaseDate, purchase.signedDate, purchase.expiresDate, purchase.revocationDate ?? null, id);
      }
      if (userId && !known.user_id) db.prepare("UPDATE subscriptions SET user_id = ? WHERE id = ?").run(userId, id);
    }
    if (renewal) {
      db.prepare("UPDATE subscriptions SET renews = ?, grace_until = ?, renewal_signed_at = ? WHERE id = ? AND (renewal_signed_at IS NULL OR renewal_signed_at <= ?)")
        .run(renewal.autoRenewStatus === 1 ? 1 : 0, renewal.gracePeriodExpiresDate ?? null, renewal.signedDate, id, renewal.signedDate);
    }
    const owner = find(purchase).user_id;
    if (owner) settle(owner);
  }

  const account = (userId) => (userId ? db.prepare("SELECT id FROM users WHERE id = ?").get(String(userId).toLowerCase())?.id ?? null : null);

  /** `GET` tells how things stand. `POST` hands over what was bought: `{ transaction, renewal? }`, both as Apple signed them. */
  async function handle({ req, res, method, path, user }) {
    if (path !== "/v1/subscription") return false;
    if (method === "GET") {
      send(res, 200, statusFor(user.id));
      return true;
    }
    if (method !== "POST") return false;
    if (!needed) {
      sendError(res, 409, "subscriptions_off", "This server needs no subscription.");
      return true;
    }
    if (!allow(`subscription:${user.id}`, { windowMs: 60_000, max: 20 })) {
      sendError(res, 429, "rate_limited", "Too many attempts. Try again shortly.");
      return true;
    }
    const body = await readJson(req);
    let purchase, renewal;
    try {
      purchase = checked(body.transaction);
      renewal = purchase && renewalOf(body.renewal, purchase);
    } catch (error) {
      sendError(res, 400, "invalid_purchase", `The purchase could not be checked. ${error instanceof SyntaxError || error.code ? "" : error.message}`.trim());
      return true;
    }
    if (!purchase) {
      sendError(res, 403, "test_purchase", "This is a test purchase, and this server takes only real ones.");
      return true;
    }
    // The app writes the account into each purchase. After that account is gone, the next one of the same person may have it.
    const owner = find(purchase)?.user_id ?? account(purchase.appAccountToken);
    if (owner && owner !== user.id) {
      sendError(res, 409, "purchase_in_use", "This subscription belongs to another Hugsper account.");
      return true;
    }
    keep(purchase, renewal, user.id);
    send(res, 200, statusFor(user.id));
    return true;
  }

  /** App Store Server Notifications, version 2. Anyone can call this address, so only Apple's signature counts. */
  async function hear({ req, res, method, path, address }) {
    if (!needed || method !== "POST" || path !== "/v1/store/notifications") return false;
    if (!allow(`store:${address}`, { windowMs: 60_000, max: 600 })) {
      sendError(res, 429, "rate_limited", "Too many requests.");
      return true;
    }
    const { signedPayload } = await readJson(req);
    try {
      const { data } = read(signedPayload, { now: now() });
      if (data?.signedTransactionInfo && products.includes(read(data.signedTransactionInfo, { now: now() }).productId)) {
        const purchase = checked(data.signedTransactionInfo);
        const owner = purchase && account(purchase.appAccountToken);
        // One that nobody here has shown yet waits until the app does so.
        if (purchase && (owner || find(purchase))) keep(purchase, renewalOf(data.signedRenewalInfo, purchase), owner);
      }
    } catch (error) {
      sendError(res, 400, "invalid_notification", "This is not signed by Apple.");
      return true;
    }
    // Also for test purchases and tips, which do not count here. Otherwise Apple would send them again.
    send(res, 200, { ok: true });
    return true;
  }

  /** For the export of an account. */
  const exportFor = (userId) => db.prepare("SELECT product, environment, bought_at, ends_at, renews, revoked_at, room_id FROM subscriptions WHERE user_id = ?").all(userId);

  return { handle, hear, refuses, settle, exportFor, statusFor, needed };
}
