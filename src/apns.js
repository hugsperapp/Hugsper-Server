import { createPrivateKey, sign } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import http2 from "node:http2";
import { join } from "node:path";
import { isQuiet } from "./quiet.js";

const LIVE = "https://api.push.apple.com", TEST = "https://api.sandbox.push.apple.com";
const LOOK_AGAIN_MS = 15_000;
const MINUTE = 60_000;
/** Apple holds back an app whose widgets or background work are woken too often. */
const WIDGET_GAP_MS = 20_000, CALM_WIDGET_GAP_MS = 5 * MINUTE, WAKE_GAP_MS = MINUTE, CALM_WAKE_GAP_MS = 20 * MINUTE;

const base64url = (value) => Buffer.from(value).toString("base64url");

/**
 * The key from Apple's developer page. Put the file `AuthKey_XXXXXXXXXX.p8` into the data folder, with its name as it is,
 * and the team into `settings.json`: { "appleTeam": "XXXXXXXXXX" }. The variables APNS_KEY_ID, APNS_TEAM_ID, and
 * APNS_KEY_PATH do the same. The same key can be allowed to end a sign-in with Apple (see `appleAuth.js`).
 */
export function createAppleKey(dataDir) {
  let found = null, lookedAt = -Infinity;

  function look() {
    if (process.env.APNS_KEY_ID && process.env.APNS_TEAM_ID && process.env.APNS_KEY_PATH) {
      return { keyId: process.env.APNS_KEY_ID, teamId: process.env.APNS_TEAM_ID, path: process.env.APNS_KEY_PATH };
    }
    try {
      const { appleTeam } = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
      const file = readdirSync(dataDir).find((name) => /^AuthKey_[A-Z0-9]{10}\.p8$/.test(name));
      return file && /^[A-Z0-9]{10}$/.test(appleTeam) ? { keyId: file.slice(8, 18), teamId: appleTeam, path: join(dataDir, file) } : null;
    } catch { return null; }
  }

  /** Also notices a key that is added while the server runs. */
  function current() {
    if (found && existsSync(found.path)) return found;
    if (Date.now() - lookedAt < LOOK_AGAIN_MS) return null;
    lookedAt = Date.now();
    found = null;
    const next = look();
    if (!next) return null;
    try { found = { ...next, key: createPrivateKey(readFileSync(next.path)) }; } catch (error) { console.error("Apple's key cannot be read:", error.message); }
    return found;
  }

  function token(claims) {
    const { keyId, teamId, key } = current();
    const unsigned = `${base64url(JSON.stringify({ alg: "ES256", kid: keyId }))}.${base64url(JSON.stringify({ iss: teamId, iat: Math.floor(Date.now() / 1000), ...claims }))}`;
    return `${unsigned}.${sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  }

  return { current, token };
}

/** Sends to Apple over one lasting connection per address, as Apple asks for. */
function createLine() {
  const sessions = new Map();

  function session(host) {
    const open = sessions.get(host);
    if (open && !open.closed && !open.destroyed) return open;
    const next = http2.connect(host);
    const forget = () => { if (sessions.get(host) === next) sessions.delete(host); };
    next.on("error", forget);
    next.on("goaway", forget);
    next.on("close", forget);
    // An unused connection must not keep the process alive.
    next.unref();
    sessions.set(host, next);
    return next;
  }

  /** Resolves with status 0 when Apple could not be reached. */
  function post(host, headers, payload) {
    return new Promise((resolve) => {
      let status = 0, text = "";
      let request;
      try { request = session(host).request({ ":method": "POST", ...headers }); } catch { return resolve({ status: 0 }); }
      request.setTimeout(10_000, () => { sessions.delete(host); request.close(http2.constants.NGHTTP2_CANCEL); });
      request.on("response", (answer) => { status = Number(answer[":status"] || 0); });
      request.on("data", (part) => { text += part; });
      request.on("error", () => {});
      request.on("close", () => {
        let reason;
        try { reason = JSON.parse(text).reason; } catch { /* no reason given */ }
        resolve({ status, reason });
      });
      request.end(JSON.stringify(payload));
    });
  }

  return { post, close: () => { for (const open of sessions.values()) open.close(); } };
}

export function createPushSender({ db, now, appleKey, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const line = createLine();
  /** Every device gets the topic of the app that it registered with. Devices from before the rename have none. */
  const topicOf = (device) => device.platform === "watch"
    ? process.env.APNS_WATCH_TOPIC || device.app || "app.soulbeat.phone.watchapp"
    : process.env.APNS_PHONE_TOPIC || device.app || "app.soulbeat.phone";
  let bearer = null, bearerKey = null, bearerAt = 0;

  function authorization() {
    const { keyId } = appleKey.current();
    // Apple wants the same one for at least 20 minutes and at most an hour.
    if (!bearer || bearerKey !== keyId || Date.now() - bearerAt > 45 * MINUTE) [bearer, bearerKey, bearerAt] = [`bearer ${appleKey.token()}`, keyId, Date.now()];
    return bearer;
  }

  const enabled = () => Boolean(appleKey.current());
  const appsOf = (userId) => db.prepare("SELECT * FROM devices WHERE user_id = ? AND kind = 'app'").all(userId);

  /** An app from Xcode and one from the App Store use different addresses. The device's token does not say which. */
  const hosts = (device) => process.env.APNS_URL ? [process.env.APNS_URL] : device.sandbox === 0 ? [LIVE, TEST] : [TEST, LIVE];

  async function deliver(device, headers, payload, waits = [0, 1_500, 6_000]) {
    const topic = topicOf(device);
    for (const wait of waits) {
      if (wait) await pause(wait);
      let answer = { status: 0 };
      for (const host of hosts(device)) {
        answer = await line.post(host, {
          ":path": `/3/device/${device.token}`, authorization: authorization(),
          "apns-topic": device.kind === "widgets" ? `${topic}.push-type.widgets` : device.kind === "calls" ? `${topic}.voip` : topic, ...headers,
        }, payload);
        if (answer.status === 200) {
          db.prepare("UPDATE devices SET sandbox = ?, reached_at = ? WHERE token = ?").run(host === LIVE ? 0 : 1, now(), device.token);
          return true;
        }
        if (answer.reason !== "BadDeviceToken") break;
      }
      // The app was deleted, or the token belongs to another app.
      if (answer.status === 410 || ["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"].includes(answer.reason)) {
        db.prepare("DELETE FROM devices WHERE token = ?").run(device.token);
        return false;
      }
      if (["ExpiredProviderToken", "InvalidProviderToken"].includes(answer.reason)) bearer = null;
      if (answer.status && answer.status !== 429 && answer.status < 500 && !answer.reason?.endsWith("ProviderToken")) {
        console.error(`Apple refused a notification: ${answer.status} ${answer.reason || ""}`);
        return false;
      }
    }
    return false;
  }

  /** `asked` is for a test that the person wants right now: it comes in quiet times too. */
  function mayDisturb(userId, asked = false) {
    const user = db.prepare("SELECT availability FROM users WHERE id = ?").get(userId);
    return Boolean(user) && (asked || !["quiet", "hidden"].includes(user.availability));
  }

  /**
   * Rings like a phone call on the iPhones where that is on for `kind` ("live" or "video").
   * Returns the devices that ring, so they do not get a notification as well.
   */
  async function ring(userId, { room, from, name, kind }) {
    if (!enabled() || !mayDisturb(userId)) return [];
    const devices = db.prepare("SELECT * FROM devices WHERE user_id = ? AND kind = 'calls'").all(userId)
      .filter((device) => device.rings?.split(",").includes(kind) && !isQuiet(device.quiet, now()));
    const rung = await Promise.all(devices.map(async (device) => {
      // Too late is worse than never: nobody wants a call that is already over.
      const headers = { "apns-push-type": "voip", "apns-priority": "10", "apns-expiration": String(Math.floor(now() / 1000) + 30) };
      return await deliver(device, headers, { aps: {}, room, from, name, call: kind }, [0]).catch(() => false) ? device.device : null;
    }));
    return rung.filter(Boolean);
  }

  /**
   * Tells one person.
   * The text passes through Apple, so it holds no words, places, or health values. `room` and `revision`
   * let the device ask this server for the rest before it shows the notification.
   */
  async function notify(userId, { title, body, page = "us", urgent = false, room, revision, type, without = [] }) {
    if (!enabled()) return { delivered: false, reason: "no_key" };
    const asked = type === "test";
    if (!mayDisturb(userId, asked)) return { delivered: false, reason: "quiet" };
    const devices = appsOf(userId).filter((device) => (asked || !isQuiet(device.quiet, now())) && !without.includes(device.device));
    const results = await Promise.all(devices.map((device) => deliver(device, {
      "apns-push-type": "alert", "apns-priority": "10",
      // After a few minutes, "is talking live" is no longer true.
      "apns-expiration": String(Math.floor(now() / 1000) + (["live.joined", "call.joined"].includes(type) ? 180 : 12 * 3600)),
      // iPhone and watch get the same one, and the system shows it only once.
      ...(revision ? { "apns-collapse-id": `news-${revision}` } : {}),
    }, {
      aps: {
        alert: { title, body }, sound: device.sound || "default", "mutable-content": 1, "thread-id": room || "hugsper",
        ...(["reaction", "attention", "haptic", "tap", "message", "media.added", "voice"].includes(type) ? { category: "news" } : {}),
        // Its own buttons: a few words of praise.
        ...(type === "workout.done" ? { category: "workout" } : {}),
        ...(urgent && device.time_sensitive ? { "interruption-level": "time-sensitive" } : {}),
      },
      page, room, revision, type,
    }).catch(() => false)));
    return { delivered: results.some(Boolean) };
  }

  const woken = new Map(), waiting = new Map();
  /** At most one in `gap`. What comes too early is sent when the time is over, so the last change is never lost. */
  function spaced(key, gap, work) {
    const left = gap - (Date.now() - (woken.get(key) ?? -Infinity));
    if (left <= 0) {
      clearTimeout(waiting.get(key)?.timer);
      waiting.delete(key);
      woken.set(key, Date.now());
      return void work();
    }
    const planned = waiting.get(key);
    if (planned && planned.at <= Date.now() + left) return;
    clearTimeout(planned?.timer);
    const timer = setTimeout(() => { waiting.delete(key); woken.set(key, Date.now()); work(); }, left);
    timer.unref();
    waiting.set(key, { timer, at: Date.now() + left });
  }

  /** Something that a widget shows has changed. `soon` is for what people wait for, such as a feeling. */
  function refresh(userId, { soon = false } = {}) {
    if (!enabled()) return;
    const devices = db.prepare("SELECT * FROM devices WHERE user_id = ?").all(userId);
    for (const device of devices) {
      if (device.kind === "widgets") {
        spaced(device.token, soon ? WIDGET_GAP_MS : CALM_WIDGET_GAP_MS, () => void deliver(device, { "apns-push-type": "widgets", "apns-priority": soon ? "10" : "5" }, { aps: { "content-changed": true } }, [0]).catch(() => {}));
      } else if (device.kind === "app" && !soon && !devices.some((other) => other.kind === "widgets" && other.platform === device.platform)) {
        // Older systems have no push for widgets. The app is woken for a moment instead.
        // What comes with a notification does not need that: the notification itself brings the widgets up to date.
        wake(device, CALM_WAKE_GAP_MS);
      }
    }
  }

  const wake = (device, gap) => spaced(`wake ${device.token}`, gap, () => void deliver(device, { "apns-push-type": "background", "apns-priority": "5" }, { aps: { "content-available": 1 } }, [0]).catch(() => {}));

  /** Lets the closed app fetch something it needs, such as reminders that it plans itself. */
  function wakeApps(userId) { if (enabled()) for (const device of appsOf(userId)) wake(device, WAKE_GAP_MS); }

  /** Apple has taken a notification for this person's phone or watch before, so no other way is needed. */
  const reaches = (userId) => enabled() && appsOf(userId).some((device) => device.reached_at);

  function close() {
    for (const { timer } of waiting.values()) clearTimeout(timer);
    waiting.clear();
    line.close();
  }

  return { enabled, notify, ring, refresh, wakeApps, reaches, close };
}
