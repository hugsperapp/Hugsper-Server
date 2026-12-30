import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

// Apple's push server and Apple's sign-in, both on this computer.
const pushes = [], asked = [], refusals = new Map();
const signer = generateKeyPairSync("rsa", { modulusLength: 2048 });
let push, appleId, createApp, open = [], dataDir;

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  push = http2.createServer((req, res) => {
    let text = "";
    req.on("data", (part) => { text += part; });
    req.on("end", () => {
      const token = req.url.split("/").pop(), refusal = refusals.get(token)?.shift();
      pushes.push({ token, session: req.stream.session, kind: req.headers["apns-push-type"], topic: req.headers["apns-topic"], priority: req.headers["apns-priority"], collapse: req.headers["apns-collapse-id"], refusal: refusal?.[1], ...JSON.parse(text) });
      res.writeHead(refusal?.[0] ?? 200);
      res.end(refusal ? JSON.stringify({ reason: refusal[1] }) : "");
    });
  });
  appleId = http.createServer((req, res) => {
    let text = "";
    req.on("data", (part) => { text += part; });
    req.on("end", () => {
      asked.push([req.url, Object.fromEntries(new URLSearchParams(text))]);
      if (req.url === "/auth/keys") return res.end(JSON.stringify({ keys: [{ ...signer.publicKey.export({ format: "jwk" }), kid: "one" }] }));
      res.end(req.url === "/auth/token" ? JSON.stringify({ refresh_token: "grant-1" }) : "");
    });
  });
  process.env.APNS_URL = await listen(push);
  process.env.APPLE_ID_URL = await listen(appleId);
  ({ createApp } = await import("../src/app.js"));
  dataDir = folder();
});
beforeEach(() => { pushes.length = 0; asked.length = 0; });
after(() => { for (const server of [...open, appleId]) server.close(); push.close(); });

function folder(withKey = true) {
  const place = mkdtempSync(join(tmpdir(), "hugsper-apple-"));
  if (withKey) addKey(place);
  return place;
}
function addKey(place) {
  writeFileSync(join(place, "AuthKey_ABCDEFGHIJ.p8"), generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(join(place, "settings.json"), JSON.stringify({ appleTeam: "TEAM123456" }));
}

async function start(options = {}) {
  const { server, db } = createApp({ dataDir: folder(), reach: { key: "k" }, ...options });
  const base = await listen(server);
  open.push(server);
  const call = async (path, { method = "GET", token, body, headers = {} } = {}) => {
    const response = await fetch(`${base}${path}`, { method, body: body && JSON.stringify(body), headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
    return { status: response.status, ...(await response.json()) };
  };
  const person = async (name) => { const { user, session } = await call("/v1/auth/dev", { method: "POST", body: { displayName: name } }); return { id: user.id, token: session.accessToken }; };
  const pair = async () => {
    const [a, b] = [await person("Ann"), await person("Ben")];
    const { room } = await call("/v1/rooms", { method: "POST", token: a.token, body: {} });
    const { invite } = await call(`/v1/rooms/${room.id}/invites`, { method: "POST", token: a.token, body: {} });
    await call("/v1/invites/accept", { method: "POST", token: b.token, body: { code: invite.code } });
    return { a, b, room: room.id };
  };
  const register = (who, body) => call("/v1/devices", { method: "POST", token: who.token, body: { platform: "ios", ...body } });
  const kiss = (who, room) => call(`/v1/rooms/${room}/reactions`, { method: "POST", token: who.token, body: { kind: "kiss" } });
  return { call, person, pair, register, kiss, db };
}

function identity({ sub = "apple-1", nonce = "secret", aud = "app.soulbeat.phone", exp = Date.now() / 1000 + 600, key = signer.privateKey } = {}) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ alg: "RS256", kid: "one" })}.${part({ iss: "https://appleid.apple.com", sub, aud, exp, nonce: createHash("sha256").update(nonce).digest("hex") })}`;
  return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")}`;
}

test("the key can be added while the server runs, and the app learns whether push works", async () => {
  const place = folder(false);
  const { person, register, call } = await start({ dataDir: place });
  const ann = await person("Ann");
  assert.equal((await register(ann, { token: "early" })).delivery, "stored");
  assert.deepEqual((await call("/v1/devices/test", { method: "POST", token: ann.token })).reason, "no_key");
  const other = folder(true);
  const second = await start({ dataDir: other });
  const ben = await second.person("Ben");
  assert.equal((await second.register(ben, { token: "late" })).delivery, "push");
  const answer = await second.call("/v1/devices/test", { method: "POST", token: ben.token });
  assert.equal(answer.ok, true);
  assert.equal(pushes.at(-1).token, "late");
});

test("a notification names its event, holds no words, and uses one connection", async () => {
  const { pair, register, call, kiss } = await start();
  const { a, b, room } = await pair();
  await register(b, { token: "phone" });
  await register(b, { token: "watch", platform: "watch" });
  const { event } = await call(`/v1/rooms/${room}/messages`, { method: "POST", token: a.token, body: { text: "Secret words" } });
  await kiss(a, room);
  await wait(200);
  const alerts = pushes.filter((item) => item.kind === "alert");
  assert.equal(alerts.length, 4);
  assert.doesNotMatch(JSON.stringify(alerts.map((item) => ({ ...item, session: null }))), /Secret/);
  const [first, onWatch] = alerts.filter((item) => item.revision === event.revision);
  // The same name on both devices, so the system shows it once.
  assert.equal(first.collapse, `news-${event.revision}`);
  assert.equal(onWatch.collapse, first.collapse);
  assert.deepEqual([first.room, first.type, first.aps["mutable-content"], first.aps.category], [room, "message", 1, "news"]);
  assert.equal(new Set(pushes.map((item) => item.session)).size, 1);
});

test("widgets are told at once about a feeling, and not too often about the rest", async () => {
  const { pair, register, call, kiss } = await start();
  const { a, b, room } = await pair();
  await register(b, { token: "app" });
  await register(b, { token: "faces", kind: "widgets" });
  await register(b, { token: "wrist", platform: "watch" });
  const remind = () => call(`/v1/rooms/${room}/reminders`, { method: "POST", token: a.token, body: { title: "Tulips", dueAt: Date.now() + 9e6 } });
  await kiss(a, room);
  await kiss(a, room);
  await wait(150);
  const widgets = () => pushes.filter((item) => item.token === "faces");
  assert.equal(widgets().length, 1);
  assert.deepEqual([widgets()[0].kind, widgets()[0].topic, widgets()[0].aps], ["widgets", "app.soulbeat.phone.push-type.widgets", { "content-changed": true }]);
  pushes.length = 0;
  await remind();
  await remind();
  await wait(150);
  assert.equal(widgets().length, 0);
  // Both apps plan the alarm themselves, so they are woken, silently and once.
  assert.deepEqual(pushes.map((item) => [item.token, item.kind, item.priority]).sort(), [["app", "background", "5"], ["wrist", "background", "5"]]);
});

test("quiet times hold back everything but a test that the person asks for", async () => {
  const { pair, register, call, kiss } = await start();
  const { a, b, room } = await pair();
  const always = { from: 0, until: 0, zone: "UTC" };
  await register(b, { token: "sleeping", device: "phone", quiet: always });
  // An app from before asks for a kind of ringing that does not exist any more.
  await register(b, { token: "bell", device: "phone", kind: "calls", rings: ["sos", "live"], quiet: always });
  await kiss(a, room);
  await call(`/v1/rooms/${room}/attention`, { method: "POST", token: a.token, body: {} });
  await call(`/v1/rooms/${room}/live/join`, { method: "POST", token: a.token, body: {} });
  await wait(150);
  assert.deepEqual(pushes.filter((item) => ["alert", "voip"].includes(item.kind)), []);
  assert.equal((await call("/v1/devices/test", { method: "POST", token: b.token })).ok, true);
  assert.deepEqual(pushes.filter((item) => item.kind === "alert").map((item) => item.type), ["test"]);
});

test("a token that Apple no longer knows is forgotten, and a new one replaces the old", async () => {
  const { pair, register, kiss, call, db } = await start();
  const { a, b, room } = await pair();
  const tokens = () => db.prepare("SELECT token FROM devices ORDER BY token").all().map((row) => row.token);
  await register(b, { token: "old", device: "iphone" });
  await register(b, { token: "new", device: "iphone" });
  await register(b, { token: "gone" });
  assert.deepEqual(tokens(), ["gone", "new"]);
  refusals.set("gone", [[410, "Unregistered"]]);
  refusals.set("new", [[503, "Shutdown"]]);
  await kiss(a, room);
  await wait(1_800);
  assert.deepEqual(tokens(), ["new"]);
  // Apple was busy, so it was sent again.
  assert.equal(pushes.filter((item) => item.token === "new").length, 2);
  await call("/v1/auth/signout", { method: "POST", token: b.token });
  assert.deepEqual(tokens(), []);
});

test("signing in with Apple checks who, for which app, and for which attempt", async () => {
  const { call } = await start();
  const signIn = (body) => call("/v1/auth/apple", { method: "POST", body });
  const first = await signIn({ identityToken: identity(), nonce: "secret", displayName: "Ada", authorizationCode: "code-1" });
  assert.deepEqual([first.status, first.user.displayName], [200, "Ada"]);
  assert.equal((await signIn({ identityToken: identity(), nonce: "secret" })).user.id, first.user.id);
  const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  for (const [body, status] of [
    [{ identityToken: identity(), nonce: "other" }, 401], [{ identityToken: identity() }, 401], [{ identityToken: identity({ aud: "com.other" }), nonce: "secret" }, 401],
    [{ identityToken: identity({ exp: 1 }), nonce: "secret" }, 401], [{ identityToken: identity({ key: stranger }), nonce: "secret" }, 401], [{ appleSub: "apple-1" }, 400],
  ]) assert.equal((await signIn(body)).status, status);
  await wait(100);
  assert.deepEqual(asked.filter(([path]) => path === "/auth/token").map(([, body]) => [body.code, body.client_id, body.client_secret.split(".").length]), [["code-1", "app.soulbeat.phone", 3]]);
  // Deleting the account also ends the sign-in at Apple.
  await call("/v1/me", { method: "DELETE", token: first.session.accessToken });
  assert.deepEqual(asked.filter(([path]) => path === "/auth/revoke").map(([, body]) => body.token), ["grant-1"]);
});

test("an account with only a name keeps everything when it gets a sign-in with Apple", async () => {
  const { call, person } = await start();
  const ann = await person("Ann"), ben = await person("Ben");
  const link = (who, sub) => call("/v1/me/apple", { method: "POST", token: who.token, body: { identityToken: identity({ sub }), nonce: "secret" } });
  assert.equal((await call("/v1/me", { token: ann.token })).user.apple, false);
  assert.equal((await link(ann, "ann")).user.apple, true);
  assert.equal((await link(ann, "ann")).status, 200);
  assert.equal((await link(ann, "another")).error.code, "apple_linked");
  assert.equal((await link(ben, "ann")).error.code, "apple_in_use");
  assert.equal((await call("/v1/auth/apple", { method: "POST", body: { identityToken: identity({ sub: "ann" }), nonce: "secret" } })).user.id, ann.id);
});

test("a server for everyone needs no key, but a real sign-in", async () => {
  const { call } = await start({ testAccounts: false, reach: { key: "k", isPublic: true } });
  assert.deepEqual((await call("/health")).signIn, ["apple"]);
  assert.equal((await call("/v1/auth/dev", { method: "POST", body: { displayName: "X" } })).error.code, "test_accounts_off");
  const from = (address) => ({ "x-forwarded-for": `6.6.6.6, ${address}` });
  const { status, session } = await call("/v1/auth/apple", { method: "POST", headers: from("1.1.1.1"), body: { identityToken: identity({ sub: "open" }), nonce: "secret" } });
  assert.equal(status, 200);
  assert.equal((await call("/v1/rooms", { headers: from("1.1.1.1"), token: session.accessToken })).status, 200);
  let last;
  for (let time = 0; time < 21; time += 1) last = await call("/v1/auth/apple", { method: "POST", headers: from("2.2.2.2"), body: {} });
  assert.equal(last.status, 429);
  // One address that tries too often does not lock out another.
  assert.equal((await call("/v1/auth/apple", { method: "POST", headers: from("3.3.3.3"), body: {} })).status, 400);
});

test("each device has the sound it chose", async () => {
  const { pair, register, kiss, call } = await start();
  const { a, b, room } = await pair();
  await register(b, { token: "phone", sound: "own-1798460000.wav" });
  await register(b, { token: "watch", platform: "watch" });
  await register(b, { token: "odd", sound: "../secret.caf" });
  await kiss(a, room);
  await wait(200);
  const sound = (token) => pushes.filter((push) => push.token === token && push.kind === "alert").at(-1).aps.sound;
  assert.deepEqual([sound("phone"), sound("watch"), sound("odd")], ["own-1798460000.wav", "default", "default"]);
});

test("live voice and video ring like a call only where that is turned on", async () => {
  const { call, pair, register, db } = await start({ dataDir: folder() });
  const { a, b, room } = await pair();
  await register(b, { token: "app", device: "phone" });
  await register(b, { token: "watch", device: "watch", platform: "watch" });
  const go = async (what) => {
    pushes.length = 0;
    await call(`/v1/rooms/${room}/${what}`, { method: "POST", token: a.token, body: {} });
    await wait(150);
    return pushes.map((one) => [one.token, one.kind]).sort();
  };
  assert.deepEqual(await go("live/join"), [["app", "alert"], ["watch", "alert"]]);
  await go("live/leave");

  await register(b, { token: "bell", device: "phone", kind: "calls", rings: ["video", "nonsense"] });
  assert.equal(db.prepare("SELECT rings FROM devices WHERE token = 'bell'").get().rings, "video");
  // The iPhone rings instead of showing a notification. The watch still shows one.
  assert.deepEqual(await go("call/join"), [["bell", "voip"], ["watch", "alert"]]);
  const rung = pushes.find((one) => one.token === "bell");
  assert.deepEqual([rung.topic, rung.room, rung.from, rung.name, rung.call, rung.alert], ["app.soulbeat.phone.voip", room, a.id, "Ann", "video", undefined]);
  // The voice of a video does not ring by itself, and the second person in it rings nobody.
  assert.deepEqual(await go("live/join"), []);
  assert.deepEqual(await go("call/leave"), []);

  await register(b, { token: "bell", device: "phone", kind: "calls", rings: [] });
  assert.equal(db.prepare("SELECT count(*) AS n FROM devices WHERE kind = 'calls'").get().n, 0);
});

test("quiet mode and an open app keep a call from ringing", async () => {
  for (const [quiet, open, rings] of [[false, false, 1], [true, false, 0], [false, true, 0]]) {
    const { call, pair, register, db } = await start({ dataDir: folder() });
    const { a, b, room } = await pair();
    await register(b, { token: "bell", device: "phone", kind: "calls", rings: ["live"] });
    if (quiet) db.prepare("UPDATE users SET availability = 'quiet' WHERE id = ?").run(b.id);
    if (open) await call("/v1/presence/heartbeat", { method: "POST", token: b.token, body: { roomId: room, availability: "available", appState: "active", page: "us", device: "phone" } });
    pushes.length = 0;
    await call(`/v1/rooms/${room}/live/join`, { method: "POST", token: a.token, body: {} });
    await wait(150);
    assert.equal(pushes.filter((one) => one.kind === "voip").length, rings);
  }
});

const NEW = "app.hugsper.phone", NEW_WATCH = "app.hugsper.phone.watchapp";

test("the app before the rename and the new one each get their pushes under their own topic", async () => {
  const { pair, register, call, db } = await start({ dataDir: folder() });
  const { a, b, room } = await pair();
  // A device that was registered before the server knew of two apps has no app noted.
  db.prepare("INSERT INTO devices (token, user_id, platform, updated_at) VALUES ('before', ?, 'ios', 0)").run(b.id);
  await register(b, { token: "old", device: "a" });
  await register(b, { token: "old-watch", device: "b", platform: "watch" });
  await register(b, { token: "new", device: "c", app: NEW });
  await register(b, { token: "new-watch", device: "d", platform: "watch", app: NEW_WATCH });
  await register(b, { token: "old-bell", device: "a", kind: "calls", rings: ["video"] });
  await register(b, { token: "new-bell", device: "c", kind: "calls", rings: ["video"], app: NEW });
  await register(b, { token: "old-face", device: "a", kind: "widgets" });
  await register(b, { token: "new-face", device: "c", kind: "widgets", app: NEW });
  // Neither a name that the server does not know, nor the name of the other device, is taken.
  await register(b, { token: "odd", device: "e", app: "com.example.other" });
  await register(b, { token: "mixed", device: "f", platform: "watch", app: NEW });
  await call(`/v1/rooms/${room}/call/join`, { method: "POST", token: a.token, body: {} });
  await call(`/v1/rooms/${room}/reactions`, { method: "POST", token: a.token, body: { kind: "kiss" } });
  await wait(200);
  const topics = Object.fromEntries(pushes.map((one) => [one.token, one.topic]));
  assert.deepEqual(topics, {
    before: "app.soulbeat.phone", old: "app.soulbeat.phone", "old-watch": "app.soulbeat.phone.watchapp", new: NEW, "new-watch": NEW_WATCH,
    "old-bell": "app.soulbeat.phone.voip", "new-bell": `${NEW}.voip`,
    "old-face": "app.soulbeat.phone.push-type.widgets", "new-face": `${NEW}.push-type.widgets`,
    odd: "app.soulbeat.phone", mixed: "app.soulbeat.phone.watchapp",
  });
});

test("on one device the new app takes the old one's place, and never the other way round", async () => {
  const { person, register, db } = await start({ dataDir: folder() });
  const ann = await person("Ann");
  const tokens = () => db.prepare("SELECT token FROM devices ORDER BY token").all().map((row) => row.token);
  await register(ann, { token: "old", device: "phone" });
  await register(ann, { token: "new", device: "phone", app: NEW });
  assert.deepEqual(tokens(), ["new"]);
  await register(ann, { token: "old", device: "phone" });
  assert.deepEqual(tokens(), ["new", "old"]);
});

test("signing in from the new app finds the same account, with its room", async () => {
  const { call } = await start({ dataDir: folder() });
  const signIn = async (path, aud, extra = {}, sub = "apple-same") => call(path, { method: "POST", body: { identityToken: identity({ aud, sub }), nonce: "secret" }, ...extra });
  const before = await signIn("/v1/auth/apple", "app.soulbeat.phone");
  const { room } = await call("/v1/rooms", { method: "POST", token: before.session.accessToken, body: {} });
  asked.length = 0;
  for (const aud of [NEW, NEW_WATCH]) {
    const now = await call("/v1/auth/apple", { method: "POST", body: { identityToken: identity({ aud, sub: "apple-same" }), nonce: "secret", displayName: "Another", authorizationCode: `code-${aud}` } });
    assert.deepEqual([now.status, now.user.id, now.user.displayName], [200, before.user.id, before.user.displayName]);
    assert.deepEqual((await call("/v1/rooms", { token: now.session.accessToken })).rooms.map((one) => one.id), [room.id]);
  }
  await wait(100);
  // Apple's sign-in is kept and later ended under the name of the app that asked.
  assert.deepEqual(asked.filter(([path]) => path === "/auth/token").map(([, body]) => body.client_id), [NEW, NEW_WATCH]);
  // An account that was made with only a name, and linked to Apple in the old app, is found the same way.
  const { user, session } = await call("/v1/auth/dev", { method: "POST", body: { displayName: "Ben" } });
  await call("/v1/me/apple", { method: "POST", token: session.accessToken, body: { identityToken: identity({ aud: "app.soulbeat.phone", sub: "apple-ben" }), nonce: "secret" } });
  assert.equal((await call("/v1/auth/apple", { method: "POST", body: { identityToken: identity({ aud: NEW, sub: "apple-ben" }), nonce: "secret" } })).user.id, user.id);
});
