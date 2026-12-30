import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";

/** Rooms are kept apart. These tests try to get from one into another, in every way the apps know. */
let server, base, db;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const M4A = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A "), Buffer.alloc(200, 5)]);
const wav = () => {
  const data = Buffer.alloc(44 + 16_000);
  data.write("RIFF", 0, "latin1"); data.writeUInt32LE(36 + 16_000, 4); data.write("WAVEfmt ", 8, "latin1");
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(16_000, 24); data.writeUInt32LE(32_000, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36, "latin1"); data.writeUInt32LE(16_000, 40);
  return data;
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const today = new Date().toISOString().slice(0, 10);

async function call(who, path, body, { method = body === undefined ? "GET" : "POST", raw, type, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method, body: raw ?? (body ? JSON.stringify(body) : undefined),
    headers: { "content-type": type || "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...headers },
  });
  const data = Buffer.from(await response.arrayBuffer());
  let answer = {};
  try { answer = JSON.parse(data); } catch { /* not JSON */ }
  return { status: response.status, text: data.toString("latin1"), ...answer };
}
const put = (who, path, body) => call(who, path, body, { method: "PUT" });

async function person(name) {
  const { user, session } = await call(null, "/v1/auth/dev", { displayName: name });
  return { id: user.id, name, token: session.accessToken };
}
const newRoom = async (who) => (await call(who, "/v1/rooms", {})).room.id;
const codeFor = async (who, room) => (await call(who, `/v1/rooms/${room}/invites`, {})).invite.code;
const join2 = async (who, code) => call(who, "/v1/invites/accept", { code });
async function pair(a, b) {
  const room = await newRoom(a);
  assert.equal((await join2(b, await codeFor(a, room))).status, 200);
  return room;
}
const beat = (who, room, appState = "active", device = "phone") => call(who, "/v1/presence/heartbeat", { roomId: room, availability: "available", appState, page: "draw", device });
const inRoom = async (viewer, room, other) => (await call(viewer, `/v1/rooms/${room}`)).room.members.find((member) => member.id === other.id);

/** Reads a room's live stream until `close`. */
async function listen(who, room) {
  const stop = new AbortController(), heard = [];
  const response = await fetch(`${base}/v1/rooms/${room}/stream?after=0`, { headers: { authorization: `Bearer ${who.token}` }, signal: stop.signal });
  (async () => { try { for await (const part of response.body) for (const line of Buffer.from(part).toString().split("\n")) if (line.startsWith("data: ")) heard.push(JSON.parse(line.slice(6))); } catch { /* closed */ } })();
  await wait(60);
  return { heard, close: () => stop.abort() };
}

/** Two people who share everything that can be shared. */
async function fill(a, b, room, word) {
  const at = `/v1/rooms/${room}`, made = {};
  const ok = (answer) => { assert.ok(answer.status < 300, `${answer.status} ${answer.text.slice(0, 200)}`); return answer; };
  for (const [x, y] of [[a, b], [b, a]]) {
    for (const metric of ["steps", "sit", "active", "workouts", "heartRate", "liveHeartRate", "weight", "cycle", "cycleEdit"]) ok(await call(x, "/v1/health/consent", { partnerId: y.id, metric, granted: true }));
    ok(await put(x, "/v1/nearness/share", { partnerId: y.id, on: true }));
    ok(await call(x, "/v1/nearness", { latitude: 52.52, longitude: 13.405, accuracy: 10 }));
  }
  ok(await put(a, "/v1/care", { subjectId: b.id, kind: "steps", value: 1_000, enabled: true }));
  ok(await call(b, "/v1/health/summary", { partnerId: a.id, day: today, steps: 7_777, heartRate: { latest: 71, at: Date.now() } }));
  ok(await call(b, "/v1/health/live", { partnerId: a.id, bpm: 72 }));
  ok(await put(b, "/v1/body", { kind: "weight", day: today, value: 61.5 }));
  const { note } = ok(await call(a, `${at}/notes`, { title: `${word} note`, items: [`${word} item`] }));
  [made.note, made.item, made.code] = [note.id, note.items[0].id, await codeFor(a, room)];
  made.reminder = ok(await call(a, `${at}/reminders`, { title: `${word} reminder`, dueAt: Date.now() + 9e6 })).reminder.id;
  made.sticker = ok(await call(a, `${at}/stickers`, undefined, { method: "POST", raw: PNG, type: "image/png" })).sticker.id;
  made.tune = ok(await call(a, `${at}/tunes`, undefined, { method: "POST", raw: wav(), type: "audio/wav" })).tune.id;
  made.sticky = ok(await call(a, `${at}/stickies`, { paper: "Sky" })).note.id;
  made.media = ok(await call(a, `${at}/media?text=${word}`, undefined, { method: "POST", raw: PNG, type: "image/png" })).item.id;
  made.voice = ok(await call(a, `${at}/voice`, undefined, { method: "POST", raw: M4A, type: "audio/mp4", headers: { "x-duration-ms": "900" } })).voice.id;
  made.sound = ok(await call(a, "/v1/sounds", undefined, { method: "POST", raw: M4A, type: "audio/mp4", headers: { "x-duration-ms": "900" } })).voice;
  ok(await call(a, `${at}/messages`, { text: `${word} message`, voice: made.sound }));
  ok(await call(a, `${at}/canvas`, { type: "stamp", stampId: "s", emoji: "🌙", x: 0.5, y: 0.5 }));
  made.drawing = ok(await call(a, `${at}/drawings`, { title: `${word} drawing` })).drawing.id;
  return made;
}

/** Everything that could show something of `them`, their room, or what they made. */
async function lookAround(who, them, room, made) {
  const at = `/v1/rooms/${room}`;
  const looks = [
    ...["", "/events?after=0", "/poll?after=0", "/stream?after=0", "/invites", "/canvas", "/drawings", "/stickies", "/thread", "/shared?kind=photos", "/shared?kind=voice&sort=largest", "/notes", "/reminders", "/stickers", "/tunes", "/media", "/voice", "/receipts", "/recording", "/recording/approvals", "/live", "/live/chunks?after=0", "/call", "/call/chunks?after=0"].map((path) => at + path),
    `/v1/drawings/${made.drawing}`, `/v1/stickies/${made.sticky}`, `/v1/stickers/${made.sticker}`, `/v1/stickers/${made.sticker}/about`, `/v1/stickers/${made.sticker}/sound`, `/v1/tunes/${made.tune}`, `/v1/media/${made.media}`, `/v1/media/${made.media}/marks`, `/v1/voice/${made.voice}`, `/v1/sounds/${made.sound}`,
  ];
  for (const path of looks) {
    const { status } = await call(who, path);
    assert.ok([403, 404].includes(status), `${path} answered ${status}`);
  }
  const changes = [
    ...["/reactions", "/attention", "/haptics", "/taps", "/touches", "/messages", "/canvas", "/drawings", "/stickies", "/notes", "/reminders", "/stickers", "/tunes", "/media", "/media/films", "/voice", "/invites", "/palette", "/receipts", "/live/join", "/live/leave", "/live/chunk", "/live/state", "/call/join", "/call/leave", "/call/state", "/call/chunk?kind=video", "/call/chunk?kind=draw", "/media/films/x", "/leave", "/members/remove"].map((path) => ["POST", at + path]),
    ["POST", `${at}/recording`], ["PUT", `${at}/recording`], ["PUT", `${at}/recording/approvals`], ["DELETE", `${at}/recording/approvals`], ["DELETE", `${at}/recording/${made.media}`],
    ["PATCH", at], ["PATCH", `/v1/media/${made.media}`], ["PATCH", `/v1/notes/${made.note}`], ["DELETE", `/v1/notes/${made.note}`], ["POST", `/v1/notes/${made.note}/items`],
    ["PATCH", `/v1/reminders/${made.reminder}`], ["DELETE", `/v1/reminders/${made.reminder}`], ["POST", `/v1/reminders/${made.reminder}/complete`], ["POST", `/v1/reminders/${made.reminder}/snooze`], ["PATCH", `/v1/notes/${made.note}/items/${made.item}`], ["DELETE", `/v1/notes/${made.note}/items/${made.item}`], ["POST", `/v1/invites/${made.code}/revoke`],
    ["POST", `/v1/drawings/${made.drawing}/open`], ["POST", `/v1/stickies/${made.sticky}/open`], ["POST", `/v1/stickies/${made.sticky}/close`], ["DELETE", `/v1/stickies/${made.sticky}`], ["DELETE", `${at}/messages/1`], ["DELETE", `/v1/drawings/${made.drawing}`], ["DELETE", `/v1/stickers/${made.sticker}`], ["PATCH", `/v1/stickers/${made.sticker}`], ["POST", `/v1/stickers/${made.sticker}/sound`], ["DELETE", `/v1/tunes/${made.tune}`], ["DELETE", `/v1/media/${made.media}`], ["DELETE", `/v1/voice/${made.voice}`],
  ];
  for (const [method, path] of changes) {
    const { status } = await call(who, path, method === "DELETE" ? undefined : { kind: "heart", title: "x", text: "x", body: "x", phrase: "here", type: "clear", roomId: room }, { method });
    assert.ok([403, 404].includes(status), `${method} ${path} answered ${status}`);
  }
  for (const other of them) {
    assert.equal((await call(who, `/v1/health/summary?ownerId=${other.id}&day=${today}`)).summary, null);
    assert.equal((await call(who, `/v1/health/live?partnerId=${other.id}`)).status, 403);
    assert.deepEqual((await call(who, `/v1/body?ownerId=${other.id}`)).entries, []);
    const care = await call(who, `/v1/care?partnerId=${other.id}`);
    assert.deepEqual([care.rules, care.aboutMe, care.available, care.alerts], [[], [], [], []]);
    assert.equal((await put(who, "/v1/care", { subjectId: other.id, kind: "steps", value: 2_000, enabled: true })).status, 403);
    assert.equal((await call(who, "/v1/health/consent", { partnerId: other.id, metric: "steps", granted: true })).status, 403);
    assert.equal((await put(who, "/v1/nearness/share", { partnerId: other.id, on: true })).status, 403);
    assert.equal((await put(who, "/v1/voice-mutes", { userId: other.id, muted: true })).status, 400);
    assert.equal((await call(who, `/v1/workouts?partnerId=${other.id}`)).tells, false);
    assert.equal((await put(who, "/v1/workouts", { partnerId: other.id, muted: true })).status, 403);
  }
  assert.ok(!(await call(who, "/v1/rooms")).rooms.some((one) => one.id === room));
}

before(async () => {
  ({ server, db } = createApp({ dataDir: mkdtempSync(join(tmpdir(), "hugsper-apart-")), reach: { key: "k", home: () => "http://10.0.0.2:8787", away: "https://home.example.org", openToApple: true } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });

test("someone from another room finds nothing, even with every address in hand", async () => {
  const [a, b, c, d] = [await person("Ann"), await person("Ben"), await person("Cleo"), await person("Dan")];
  const [one, two] = [await pair(a, b), await pair(c, d)];
  const [madeOne, madeTwo] = [await fill(a, b, one, "Moonword"), await fill(c, d, two, "Sunword")];
  await lookAround(await person("Eve"), [a, b], one, madeOne);
  // Another couple that shares just as much does not get mixed in either.
  const seen = [];
  for (const path of ["/v1/rooms", "/v1/me", "/v1/me/export", "/v1/circle", "/v1/palette", "/v1/blocks", `/v1/care?partnerId=${d.id}`, `/v1/body?ownerId=${d.id}`, `/v1/rooms/${two}/events?after=0`, `/v1/rooms/${two}/notes`, `/v1/rooms/${two}/media`]) seen.push((await call(c, path)).text);
  const all = seen.join("\n");
  assert.ok(all.includes("Sunword") && all.includes(madeTwo.note));
  for (const secret of ["Moonword", a.id, b.id, one, ...Object.values(madeOne)]) assert.ok(!all.includes(secret), secret);
  // What belongs to the other room cannot be used in one's own, and heartbeats go only to one's own.
  await call(c, `/v1/rooms/${two}/messages`, { text: "Hi", art: `sticker:${madeOne.sticker}`, voice: madeOne.sound });
  assert.ok(!(await call(d, `/v1/rooms/${two}/events?after=0`)).text.includes(madeOne.sticker));
  assert.equal((await call(d, `/v1/sounds/${madeOne.sound}`)).status, 404);
  assert.equal((await beat(c, one)).status, 403);
  // Nobody learns the name behind an id either.
  assert.equal((await call(c, "/v1/blocks", { userId: a.id })).status, 404);
  assert.equal((await call(c, "/v1/reports", { userId: a.id, reason: "x" })).status, 404);
});

test("after parting, neither keeps what the other shared", async () => {
  const [a, b] = [await person("Ann"), await person("Ben")];
  const room = await pair(a, b), made = await fill(a, b, room, "Moonword");
  assert.equal((await call(a, `/v1/health/summary?ownerId=${b.id}&day=${today}`)).summary.steps, 7_777);
  assert.equal((await call(a, `/v1/care?partnerId=${b.id}`)).alerts.length, 1);
  assert.equal((await inRoom(a, room, b)).nearness.meters, 50);

  // Removed while the app is open: the open connections go quiet at once.
  const live = await listen(b, room), left = codeFor(b, room), poll = call(b, `/v1/rooms/${room}/poll?after=999999`);
  await call(b, `/v1/rooms/${room}/live/join`, { device: "phone" });
  const code = await left;
  assert.equal((await call(a, `/v1/rooms/${room}/members/remove`, { userId: b.id })).status, 200);
  const before = live.heard.length;
  await call(a, `/v1/rooms/${room}/reactions`, { kind: "kiss" });
  await call(a, `/v1/rooms/${room}/notes`, { title: "Only for me" });
  await wait(150);
  live.close();
  assert.deepEqual(live.heard.slice(before).map((event) => event.type).filter((type) => type !== "member.left"), []);
  assert.equal(live.heard.at(-1).type, "member.left");
  assert.ok(!(await poll).text.includes("kiss"));
  assert.deepEqual((await call(a, `/v1/rooms/${room}/live`)).live.participants, []);

  await lookAround(b, [a], room, made);
  assert.equal((await call(a, `/v1/health/summary?ownerId=${b.id}&day=${today}`)).summary, null);
  assert.deepEqual((await call(a, `/v1/care?partnerId=${b.id}`)).alerts, []);
  for (const who of [a, b]) {
    const { summariesReceived, summariesShared, consents, distanceSharedWith, position } = await call(who, "/v1/me/export");
    assert.deepEqual([summariesReceived, summariesShared, consents, distanceSharedWith, position], [[], [], [], [], null]);
  }
  // A code that the one who left had written opens nothing any more.
  assert.equal((await join2(await person("Eve"), code)).status, 404);
  // Together again in a new room, everything has to be allowed again.
  await pair(a, b);
  assert.equal((await call(a, `/v1/health/summary?ownerId=${b.id}&day=${today}`)).summary, null);
});

test("an old room stays with the two who shared it", async () => {
  const [a, b, c] = [await person("Ann"), await person("Ben"), await person("Cleo")];
  const room = await newRoom(a), code = await codeFor(a, room), spare = await codeFor(a, room);
  assert.equal((await call(a, `/v1/rooms/${room}`)).room.closed, false);
  assert.equal((await join2(b, code)).status, 200);
  // A code works once, and only two people fit.
  assert.equal((await join2(c, code)).status, 404);
  assert.equal((await join2(c, spare)).status, 409);
  await call(b, `/v1/rooms/${room}/notes`, { title: "Ours" });
  await call(b, `/v1/rooms/${room}/leave`, {});
  assert.equal((await call(a, `/v1/rooms/${room}`)).room.closed, true);
  assert.equal((await join2(c, await codeFor(a, room))).error.code, "room_full");
  assert.equal((await join2(b, await codeFor(a, room))).status, 200);
  // Also when the other one deletes the account.
  await call(b, "/v1/me", undefined, { method: "DELETE" });
  assert.equal((await join2(c, await codeFor(a, room))).status, 409);
  const fresh = await pair(a, c);
  assert.deepEqual((await call(c, `/v1/rooms/${fresh}/notes`)).notes, []);
  assert.equal((await call(c, "/v1/rooms")).rooms.length, 1);
});

test("a person in two rooms is two different people to them", async () => {
  const [me, b, c] = [await person("Me"), await person("Ben"), await person("Cleo")];
  const [one, two] = [await pair(me, b), await pair(me, c)];
  const made = await fill(me, b, one, "Moonword");
  await lookAround(c, [b], one, made);
  const [atB, atC] = [await listen(b, one), await listen(c, two)];

  await beat(me, one);
  assert.deepEqual([(await inRoom(b, one, me)).presence.state, (await inRoom(b, one, me)).presence.page], ["online", "draw"]);
  const elsewhere = (await inRoom(c, two, me)).presence;
  assert.deepEqual([elsewhere.state, elsewhere.page, elsewhere.lastSeenAt, elsewhere.appState], ["offline", null, null, "inactive"]);
  await call(me, `/v1/rooms/${one}/live/join`, { device: "phone" });
  await call(me, `/v1/rooms/${one}/call/join`, { device: "phone" });
  await call(me, `/v1/rooms/${one}/reactions`, { kind: "kiss" });
  await wait(100);
  assert.ok(atB.heard.some((event) => event.type === "reaction"));
  // Not even that something is going on.
  assert.deepEqual(atC.heard.filter((event) => event.type !== "member.joined" && !(event.type === "presence" && event.payload.state === "offline")), []);
  assert.ok(!JSON.stringify(atC.heard).includes(one));

  // Going over to the other room ends what was going on in the first.
  await beat(me, two);
  assert.deepEqual((await call(b, `/v1/rooms/${one}/live`)).live.participants, []);
  assert.deepEqual((await call(b, `/v1/rooms/${one}/call`)).people, []);
  assert.equal((await inRoom(c, two, me)).presence.state, "online");
  assert.notEqual((await inRoom(b, one, me)).presence.state, "online");
  assert.equal(typeof (await inRoom(b, one, me)).presence.lastSeenAt, "number");

  // Spoken words can be in the circle for both, but only who got them can hear them.
  assert.equal((await call(b, `/v1/sounds/${made.sound}`)).status, 200);
  assert.equal((await call(c, `/v1/sounds/${made.sound}`)).status, 404);
  assert.deepEqual((await call(me, `/v1/care?partnerId=${c.id}`)).alerts, []);
  atB.close();
  atC.close();
});

test("codes cannot be guessed by trying many", async () => {
  const eve = await person("Eve");
  const answers = [];
  for (let time = 0; time < 11; time += 1) answers.push((await join2(eve, "ABCDEF")).status);
  assert.deepEqual([answers[0], answers.at(-1)], [404, 429]);
});

test("with an open server, guests need Apple and learn neither the key nor the home address", async () => {
  const guest = { "cf-connecting-ip": "203.0.113.9" };
  assert.deepEqual((await call(null, "/health", undefined, { headers: guest })).signIn, ["apple"]);
  assert.deepEqual((await call(null, "/health", undefined, { headers: { ...guest, "x-soulbeat-key": "k" } })).signIn, ["apple", "name"]);
  assert.equal((await call(null, "/v1/auth/dev", { displayName: "X" }, { headers: guest })).error.code, "test_accounts_off");
  assert.equal((await call(null, "/v1/auth/apple", {}, { headers: guest })).status, 400);
  assert.equal((await call(null, "/v1/rooms", undefined, { headers: guest })).status, 401);
  const eve = await person("Eve");
  db.prepare("UPDATE users SET apple_sub = 'apple-eve' WHERE id = ?").run(eve.id);
  const { home, away, key } = await call(eve, "/v1/server", undefined, { headers: guest });
  assert.deepEqual({ home, away, key }, { home: null, away: "https://home.example.org", key: null });
  assert.equal((await call(eve, "/v1/server", undefined, { headers: { ...guest, "x-soulbeat-key": "k" } })).key, "k");
});

test("what was left over from before goes away by itself", async () => {
  const [a, b] = [await person("Ann"), await person("Ben")];
  await fill(a, b, await pair(a, b), "Moonword");
  db.prepare("DELETE FROM memberships WHERE user_id = ?").run(b.id);
  assert.equal((await call(a, `/v1/health/summary?ownerId=${b.id}&day=${today}`)).summary, null);
  const { forgetStrangers } = await import("../src/apart.js");
  forgetStrangers(db);
  assert.equal(db.prepare("SELECT count(*) AS count FROM health_summaries WHERE owner_id = ?").get(b.id).count, 0);
});

test("the address shows a page that opens the app, without the key and without what someone wrote into the request", async () => {
  const { welcome } = await import("../src/welcome.js");
  const show = (headers) => { let text; welcome({ headers }, { writeHead() {}, end(page) { text = page; } }); return text; };
  assert.match(show({ host: "love.example.org" }), /soulbeat:\/\/server\?away=https%3A%2F%2Flove\.example\.org"/);
  assert.doesNotMatch(show({ host: '"><script>' }), /script|soulbeat:/);
});
