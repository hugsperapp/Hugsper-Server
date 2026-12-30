import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { runRetention } from "../src/retention.js";

/** What the text of `/v1/privacy` says is deleted has to be gone: rows, events, and files. */
let server, base, db, dataDir;
const DAY = 24 * 60 * 60_000;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const M4A = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A "), Buffer.alloc(200, 5)]);
const today = new Date().toISOString().slice(0, 10);

async function call(who, path, body, { method = body === undefined ? "GET" : "POST", raw, type, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method, body: raw ?? (body ? JSON.stringify(body) : undefined),
    headers: { "content-type": type || "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...headers },
  });
  const text = await response.text();
  let answer = {};
  try { answer = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, ...answer };
}
const remove = (who, path) => call(who, path, undefined, { method: "DELETE" });
async function person(name) {
  const { user, session } = await call(null, "/v1/auth/dev", { displayName: name });
  return { id: user.id, token: session.accessToken };
}
async function pair() {
  const [a, b] = [await person("Ann"), await person("Ben")];
  const room = (await call(a, "/v1/rooms", {})).room.id;
  const { invite } = await call(a, `/v1/rooms/${room}/invites`, {});
  assert.equal((await call(b, "/v1/invites/accept", { code: invite.code })).status, 200);
  return { a, b, room };
}
const speak = async (who, room, kind) => (await call(who, `/v1/rooms/${room}/voice`, undefined, { method: "POST", raw: M4A, type: "audio/mp4", headers: { "x-duration-ms": "900", ...(kind ? { "x-kind": kind, "x-recording": randomUUID() } : {}) } })).voice.id;
const filesWith = (id) => readdirSync(dataDir, { recursive: true }).map(String).filter((name) => name.includes(id));
const eventsIn = (room) => db.prepare("SELECT * FROM events WHERE room_id = ?").all(room).map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
const careEvents = (room) => eventsIn(room).filter((event) => event.type === "care.alert").map((event) => event.payload.kind);

/** `a` watches `b`, whose heart and steps then pass the limits. */
async function alarm({ a, b, room }) {
  for (const metric of ["heartRate", "steps"]) await call(b, "/v1/health/consent", { partnerId: a.id, metric, granted: true });
  for (const [kind, value] of [["heartHigh", 120], ["steps", 1_000]]) assert.equal((await call(a, "/v1/care", { subjectId: b.id, kind, value, enabled: true }, { method: "PUT" })).status, 200);
  await call(b, "/v1/health/summary", { partnerId: a.id, day: today, steps: 5_000, heartRate: { latest: 140, at: Date.now() } });
  assert.deepEqual(careEvents(room).sort(), ["heartHigh", "steps"]);
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "hugsper-gone-"));
  ({ server, db } = createApp({ dataDir, reach: { key: "k" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });

test("taking back a permission deletes the readings in the event log too", async () => {
  const us = await pair();
  await alarm(us);
  await call(us.b, "/v1/health/consent", { partnerId: us.a.id, metric: "heartRate", granted: false });
  assert.deepEqual(careEvents(us.room), ["steps"]);
});

test("care alerts leave the event log after 30 days, and with the shared room", async () => {
  const us = await pair(), others = await pair();
  await alarm(us);
  await alarm(others);
  runRetention(db, dataDir, Date.now() + 29 * DAY);
  assert.equal(careEvents(us.room).length, 2);
  await call(others.b, `/v1/rooms/${others.room}/leave`, {});
  assert.deepEqual([careEvents(others.room), careEvents(us.room).length], [[], 2]);
  await call(us.b, "/v1/health/consent", { partnerId: us.a.id, metric: "liveHeartRate", granted: true });
  await call(us.b, "/v1/health/live", { partnerId: us.a.id, bpm: 80 });
  runRetention(db, dataDir, Date.now() + 31 * DAY);
  assert.deepEqual(careEvents(us.room), []);
  assert.equal(db.prepare("SELECT count(*) AS count FROM live_heart WHERE owner_id = ?").get(us.b.id).count, 0);
});

test("alerts that were left behind before this was fixed go at the next start", async () => {
  const us = await pair();
  await alarm(us);
  db.prepare("DELETE FROM care_alerts WHERE subject_id = ? AND kind = 'heartHigh'").run(us.b.id);
  runRetention(db, dataDir);
  assert.deepEqual(careEvents(us.room), ["steps"]);
});

test("a voice message lasts 7 days, a recorded conversation until one of the two deletes it", async () => {
  const { a, b, room } = await pair();
  const [message, talk] = [await speak(a, room), await speak(a, room, "conversation")];
  runRetention(db, dataDir, Date.now() + 8 * DAY);
  assert.deepEqual([filesWith(message).length, filesWith(talk).length], [0, 1]);
  // However many messages come later, it can still be found.
  for (let time = 0; time < 31; time += 1) await speak(b, room);
  const { clips } = await call(b, `/v1/rooms/${room}/voice`);
  assert.deepEqual([clips.length, clips.at(-1).id], [31, talk]);
  assert.equal((await remove(await person("Eve"), `/v1/voice/${talk}`)).status, 403);
  // Either can delete a recording and a message, whoever spoke.
  assert.equal((await remove(b, `/v1/voice/${talk}`)).status, 200);
  assert.deepEqual([(await call(a, `/v1/voice/${talk}`)).status, filesWith(talk)], [404, []]);
  assert.equal((await remove(a, `/v1/voice/${clips[0].id}`)).status, 200);
  assert.deepEqual(filesWith(clips[0].id), []);
});

test("deleting an account takes everything the person sent, and leaves what the other one made", async () => {
  const us = await pair(), { a, b, room } = us, at = `/v1/rooms/${room}`;
  await alarm(us);
  const mine = [await speak(b, room), await speak(b, room, "conversation")], theirs = await speak(a, room);
  mine.push((await call(b, `${at}/media?text=x`, undefined, { method: "POST", raw: PNG, type: "image/png" })).item.id);
  const film = (await call(b, `${at}/media/films`, { id: randomUUID(), width: 1, height: 1, durationMs: 1 })).id;
  await call(b, `${at}/media/films/${film}?part=0`, undefined, { method: "PUT", raw: Buffer.from("half a film") });
  mine.push(film);
  for (const who of [a, b]) {
    await call(who, `${at}/messages`, { text: `words of ${who.id}` });
    await call(who, `${at}/canvas`, { type: "stroke.begin", strokeId: `${who.id} old`, points: [[0, 0]] });
  }
  // Wiping the canvas is something the person did, not something they made. It must not come undone.
  await call(b, `${at}/canvas`, { type: "clear" });
  for (const who of [a, b]) await call(who, `${at}/canvas`, { type: "stroke.begin", strokeId: `${who.id} new`, points: [[0, 0]] });
  await call(a, `${at}/notes`, { title: "Ours" });
  await call(b, `${at}/palette`, { palette: { you: 1, them: 2, sky: 3 } });
  await call(b, `${at}/live/join`, { device: "phone" });
  for (const [one, two] of [[a, b], [b, a]]) await call(one, "/v1/nearness/share", { partnerId: two.id, on: true }, { method: "PUT" });
  await call(a, "/v1/nearness", { latitude: 1, longitude: 2, accuracy: 5 });

  assert.equal((await remove(b, "/v1/me")).status, 200);
  for (const id of mine) assert.deepEqual(filesWith(id), [], id);
  const left = eventsIn(room);
  // The only trace is that someone left, so that the other app notices. It goes with the next cleaning.
  assert.deepEqual(left.filter((event) => event.actor_id === b.id || event.payload.to === b.id).map((event) => event.type), ["member.left"]);
  runRetention(db, dataDir);
  assert.ok(!JSON.stringify(eventsIn(room).filter((event) => event.type !== "member.left")).includes(b.id));
  assert.deepEqual((await call(a, `${at}/canvas`)).canvas.strokes.map((stroke) => stroke.id), [`${a.id} new`]);
  assert.deepEqual((await call(a, `${at}/live`)).live.participants, []);
  assert.equal((await call(a, "/v1/palette")).offer, null);
  assert.equal(db.prepare("SELECT count(*) AS count FROM places WHERE user_id = ?").get(a.id).count, 0);
  assert.equal(filesWith(theirs).length, 1);
  assert.equal((await call(a, `${at}/notes`)).notes.length, 1);
  assert.ok(left.some((event) => event.payload.text === `words of ${a.id}`));

  // Nobody can come back to a room without people.
  assert.equal((await remove(a, "/v1/me")).status, 200);
  assert.deepEqual(filesWith(theirs), []);
  for (const table of ["rooms", "events", "notes", "room_people"]) assert.equal(db.prepare(`SELECT count(*) AS count FROM ${table} WHERE ${table === "rooms" ? "id" : "room_id"} = ?`).get(room).count, 0, table);
});

test("a room goes when the last person leaves it", async () => {
  const { a, b, room } = await pair();
  const picture = (await call(b, `/v1/rooms/${room}/media?text=x`, undefined, { method: "POST", raw: PNG, type: "image/png" })).item.id;
  await call(b, `/v1/rooms/${room}/leave`, {});
  assert.equal(filesWith(picture).length, 1);
  await call(a, `/v1/rooms/${room}/leave`, {});
  assert.deepEqual([filesWith(picture), db.prepare("SELECT 1 FROM rooms WHERE id = ?").get(room)], [[], undefined]);
});

test("a deleted drawing leaves no lines in the event log", async () => {
  const { a, room } = await pair(), at = `/v1/rooms/${room}`;
  await call(a, `${at}/canvas`, { type: "stroke.begin", strokeId: "secret", points: [[0.1, 0.2]] });
  const { drawing } = await call(a, `${at}/drawings`, { title: "One" });
  assert.equal((await call(a, `/v1/drawings/${drawing.id}`)).canvas.strokes.length, 1);
  await remove(a, `/v1/drawings/${drawing.id}`);
  assert.ok(!JSON.stringify(eventsIn(room)).includes("secret"));
});

test("files that belong to nothing are cleared, but never because the database is a new one", async () => {
  const folder = join(dataDir, "voice"), lost = (n) => join(folder, `00000000-0000-4000-8000-00000000000${n}.m4a`);
  mkdirSync(folder, { recursive: true });
  const now = Date.now() + 10 * DAY;
  const put = (path, at) => { writeFileSync(path, "x"); utimesSync(path, at / 1000, at / 1000); };
  await person("Ann");
  const first = db.prepare("SELECT min(created_at) AS at FROM users").get().at;
  put(lost(1), first + DAY);
  put(lost(2), now - 60_000);
  put(lost(3), first - DAY);
  put(join(folder, "notes.txt"), first + DAY);
  runRetention(db, dataDir, now);
  assert.deepEqual([lost(1), lost(2), lost(3), join(folder, "notes.txt")].map((path) => existsSync(path)), [false, true, true, true]);
});
