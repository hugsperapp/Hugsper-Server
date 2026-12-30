import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";

let server, base, db, dir;
const M4A = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A "), Buffer.alloc(200, 5)]);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function call(who, method, path, body, { raw, headers = {} } = {}) {
  const response = await fetch(base + path, { method, body: raw ?? (body ? JSON.stringify(body) : undefined), headers: { "content-type": raw ? "application/octet-stream" : "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...headers } });
  const text = await response.text();
  let answer = {}; try { answer = JSON.parse(text); } catch { /* a file */ }
  return { status: response.status, ...answer };
}
const person = async (name) => { const { user, session } = await call(null, "POST", "/v1/auth/dev", { displayName: name }); return { id: user.id, token: session.accessToken }; };
const newRoom = async (a) => (await call(a, "POST", "/v1/rooms", {})).room.id;
const invite = async (a, b, room) => call(b, "POST", "/v1/invites/accept", { code: (await call(a, "POST", `/v1/rooms/${room}/invites`, {})).invite.code });
const pair = async (a, b) => { const room = await newRoom(a); assert.equal((await invite(a, b, room)).status, 200); return room; };
const yes = (who, room, allowed = true) => call(who, "PUT", `/v1/rooms/${room}/recording`, { allowed, version: "test" });
const say = (who, room, what, id = "a-1", kind = "voice") => call(who, "POST", `/v1/rooms/${room}/recording`, { what, id, kind });
async function listen(who, room) {
  const stop = new AbortController(), heard = [];
  const response = await fetch(`${base}/v1/rooms/${room}/stream?after=0`, { headers: { authorization: `Bearer ${who.token}` }, signal: stop.signal });
  (async () => { try { for await (const part of response.body) for (const line of Buffer.from(part).toString().split("\n")) if (line.startsWith("data: ")) heard.push(JSON.parse(line.slice(6))); } catch { /* closed */ } })();
  await wait(60);
  return { of: () => heard.filter((event) => event.type === "recording"), close: () => stop.abort() };
}
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "hugsper-recording-"));
  const app = createApp({ dataDir: dir }); ({ server, db } = app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections?.(); server.close(); });

test("recording needs the yes of both, in this room only", async () => {
  const [a, b, c] = [await person("A"), await person("B"), await person("C")], room = await pair(a, b), other = await pair(a, c);
  assert.deepEqual((await call(a, "GET", `/v1/rooms/${room}/recording`)).people.map((p) => [p.answered, p.allowed]), [[false, false], [false, false]]);
  assert.equal((await say(a, room, "show")).status, 409);
  await yes(a, room);
  assert.equal((await say(a, room, "show")).status, 409);
  await yes(b, room);
  assert.equal((await say(a, room, "show")).status, 202);
  assert.equal((await say(a, other, "show")).status, 409);
  await yes(c, other);
  assert.equal((await say(c, other, "show")).status, 409);
  await yes(b, room, false);
  assert.equal((await say(a, room, "show")).status, 409);
  const mine = (await call(a, "GET", `/v1/rooms/${room}/recording`)).people.find((p) => p.userId === a.id);
  assert.equal(mine.version, "test"); assert.ok(mine.updatedAt > 0);
  assert.equal((await call(c, "PUT", `/v1/rooms/${room}/recording`, { allowed: true, version: "test" })).status >= 400, true);
  assert.equal((await call(a, "PUT", `/v1/rooms/${room}/recording`, { allowed: "yes", version: "test" })).status, 400);
});

test("leaving the room takes the yes back", async () => {
  const [a, b] = [await person("A"), await person("B")], room = await pair(a, b);
  await yes(a, room); await yes(b, room);
  assert.equal((await call(b, "POST", `/v1/rooms/${room}/leave`, {})).status, 200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM recording_consents WHERE room_id = ? AND user_id = ?").get(room, b.id).n, 0);
});

test("the words reach the other device and are not stored", async () => {
  const [a, b, c] = [await person("A"), await person("B"), await person("C")], room = await pair(a, b), other = await pair(a, c);
  await yes(a, room); await yes(b, room);
  const [hearsB, hearsC] = [await listen(b, room), await listen(c, other)], before = db.prepare("SELECT revision FROM rooms WHERE id = ?").get(room).revision;
  for (const what of ["ask", "show", "seen", "gone", "stop", "end", "saved"]) assert.equal((await say(a, room, what)).status, 202);
  await wait(80);
  assert.deepEqual(hearsB.of().map((event) => event.payload.what), ["ask", "show", "seen", "gone", "stop", "end", "saved"]);
  assert.equal(hearsB.of()[0].actorId, a.id);
  assert.equal(hearsC.of().length, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type = 'recording'").get().n, 0);
  assert.equal(db.prepare("SELECT revision FROM rooms WHERE id = ?").get(room).revision, before);
  assert.equal((await say(a, room, "louder")).status, 400);
  assert.equal((await say(a, room, "seen", "../x")).status, 400);
  await call(b, "POST", "/v1/blocks", { userId: a.id });
  const count = hearsB.of().length;
  await say(a, room, "seen"); await wait(60);
  assert.equal(hearsB.of().length, count);
  hearsB.close(); hearsC.close();
});

test("a word also ends a waiting long poll", async () => {
  const [a, b] = [await person("A"), await person("B")], room = await pair(a, b);
  const waiting = call(b, "GET", `/v1/rooms/${room}/poll?after=1000000000`);
  await wait(60); await say(a, room, "seen");
  assert.equal((await waiting).events[0].payload.what, "seen");
});

test("words between two long polls are not lost", async () => {
  const [a, b] = [await person("A"), await person("B")], room = await pair(a, b), poll = () => call(b, "GET", `/v1/rooms/${room}/poll?after=1000000000&device=phone`);
  const first = poll();
  await wait(60);
  await Promise.all([say(a, room, "end"), say(a, room, "saved")]);
  const heard = [...(await first).events, ...(await poll()).events].map((event) => event.payload.what).sort();
  assert.deepEqual(heard, ["end", "saved"]);
  // Once is enough.
  const next = poll();
  await wait(60); await say(a, room, "seen", "b-2");
  assert.deepEqual((await next).events.map((event) => event.payload.id), ["b-2"]);
});

test("either person can discard a recording, before or after it has arrived", async () => {
  const [a, b, c] = [await person("A"), await person("B"), await person("C")], room = await pair(a, b), other = await pair(a, c);
  const voice = (id, kind = "conversation") => call(a, "POST", `/v1/rooms/${room}/voice`, null, { raw: M4A, headers: { "x-kind": kind, "x-duration-ms": "900", "x-recording": id } });
  const [late, early, mine] = [randomUUID(), randomUUID(), randomUUID()];
  assert.equal((await voice(late)).voice.id, late);
  assert.equal((await voice(late)).status, 409);
  // From another room it does nothing.
  assert.equal((await call(c, "DELETE", `/v1/rooms/${other}/recording/${late}`)).status, 200);
  assert.equal((await call(b, "GET", `/v1/voice/${late}`)).status, 200);
  assert.equal((await call(b, "DELETE", `/v1/rooms/${room}/recording/${late}`)).status, 200);
  assert.equal((await call(a, "GET", `/v1/voice/${late}`)).status, 404);
  assert.equal(readdirSync(join(dir, "voice")).some((name) => name.startsWith(late)), false);
  await call(b, "DELETE", `/v1/rooms/${room}/recording/${early}`);
  assert.equal((await voice(early)).status, 410);
  // A voice message of one person is no recording.
  const words = (await voice(mine, "message")).voice.id;
  assert.notEqual(words, mine);
  await call(b, "DELETE", `/v1/rooms/${room}/recording/${words}`);
  assert.equal((await call(a, "GET", `/v1/voice/${words}`)).status, 200);
});

test("the same for a film, also while it is on its way", async () => {
  const [a, b] = [await person("A"), await person("B")], room = await pair(a, b), at = `/v1/rooms/${room}/media/films`;
  const begin = (who, id) => call(who, "POST", at, { id, width: 720, height: 1280, durationMs: 900 });
  const part = (id) => call(a, "PUT", `${at}/${id}?part=0`, null, { raw: M4A });
  const [done, half] = [randomUUID(), randomUUID()];
  assert.equal((await begin(a, done)).id, done);
  // Someone else's name. Their app must not take this for "already here" and delete its own copy.
  assert.equal((await begin(b, done)).status, 400);
  await part(done);
  assert.equal((await call(a, "POST", `${at}/${done}`, {})).item.id, done);
  assert.equal((await begin(b, done)).status, 400);
  assert.equal((await begin(a, done)).status, 409);
  assert.equal((await begin(a, done.toUpperCase())).status, 409);
  assert.equal((await call(b, "DELETE", `/v1/rooms/${room}/recording/${done}`)).status, 200);
  assert.equal((await call(b, "GET", `/v1/rooms/${room}/media`)).items.length, 0);
  await begin(a, half); await part(half);
  await call(b, "DELETE", `/v1/rooms/${room}/recording/${half}`);
  assert.equal(readdirSync(join(dir, "media")).some((name) => name.startsWith(half)), false);
  assert.equal((await part(half)).status, 410);
  assert.equal((await begin(a, half)).status, 410);
  assert.equal(readdirSync(join(dir, "media")).some((name) => name.startsWith(half) || name.startsWith(done)), false);
});

test("a recording from an app without the question and the sign is refused, and nothing of it is kept", async () => {
  const [a, b] = [await person("A"), await person("B")], room = await pair(a, b);
  const voice = await call(a, "POST", `/v1/rooms/${room}/voice`, null, { raw: M4A, headers: { "x-kind": "conversation", "x-duration-ms": "900" } });
  const film = await call(a, "POST", `/v1/rooms/${room}/media/films`, { width: 720, height: 1280, durationMs: 900 });
  assert.deepEqual([voice.status, voice.error.code, film.status, film.error.code], [426, "update_required", 426, "update_required"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM voice_clips WHERE room_id = ?").get(room).n, 0);
  // A voice message is no recording.
  assert.equal((await call(a, "POST", `/v1/rooms/${room}/voice`, null, { raw: M4A, headers: { "x-duration-ms": "900" } })).status, 201);
});

test("a recording that waited on an iPhone since the version before still arrives", async () => {
  const [a, b] = [await person("A"), await person("B")], room = await pair(a, b), at = `/v1/rooms/${room}/media/films`;
  const [talk, film] = [randomUUID().toUpperCase(), randomUUID().toUpperCase()];
  const voice = () => call(a, "POST", `/v1/rooms/${room}/voice`, null, { raw: M4A, headers: { "x-kind": "conversation", "x-duration-ms": "900", "x-recording": talk } });
  assert.equal((await voice()).voice.id, talk.toLowerCase());
  assert.equal((await voice()).status, 409);
  const { id } = await call(a, "POST", at, { id: film, width: 720, height: 1280, durationMs: 900 });
  assert.equal(id, film.toLowerCase());
  await call(a, "PUT", `${at}/${id}?part=0`, null, { raw: M4A });
  assert.equal((await call(a, "POST", `${at}/${id}`, {})).status, 201);
  assert.equal((await call(b, "DELETE", `/v1/rooms/${room}/recording/${film}`)).status, 200);
  assert.equal((await call(b, "GET", `/v1/rooms/${room}/media`)).items.length, 0);
});

test("a recording that was deleted on its page does not come back when it is sent again", async () => {
  const [a, b] = [await person("A"), await person("B")], room = await pair(a, b), at = `/v1/rooms/${room}/media/films`, [talk, film] = [randomUUID(), randomUUID()];
  const voice = () => call(a, "POST", `/v1/rooms/${room}/voice`, null, { raw: M4A, headers: { "x-kind": "conversation", "x-recording": talk } });
  const begin = () => call(a, "POST", at, { id: film, width: 1, height: 1, durationMs: 1 });
  await voice(); await begin(); await call(a, "PUT", `${at}/${film}?part=0`, null, { raw: M4A }); await call(a, "POST", `${at}/${film}`, {});
  assert.equal((await call(b, "DELETE", `/v1/voice/${talk}`)).status, 200);
  assert.equal((await call(b, "DELETE", `/v1/media/${film}`)).status, 200);
  assert.deepEqual([(await voice()).status, (await begin()).status], [410, 410]);
});

test("a film that is discarded while a part arrives leaves nothing behind", async () => {
  const [a, b] = [await person("A"), await person("B")], room = await pair(a, b), at = `/v1/rooms/${room}/media/films`, film = randomUUID();
  await call(a, "POST", at, { id: film, width: 1, height: 1, durationMs: 1 });
  const slow = new ReadableStream({ async start(out) { out.enqueue(new Uint8Array(500)); await wait(150); out.enqueue(new Uint8Array(500)); out.close(); } });
  const sending = fetch(`${base}${at}/${film}?part=0`, { method: "PUT", body: slow, duplex: "half", headers: { authorization: `Bearer ${a.token}`, "content-type": "application/octet-stream" } });
  await wait(60);
  await call(b, "DELETE", `/v1/rooms/${room}/recording/${film}`);
  assert.equal((await sending).status, 410);
  assert.equal(readdirSync(join(dir, "media")).some((name) => name.startsWith(film)), false);
});

test("a device that polls two rooms misses no word in either", async () => {
  const [a, b, c] = [await person("A"), await person("B"), await person("C")], one = await pair(a, b), two = await pair(a, c);
  const poll = (room) => call(a, "GET", `/v1/rooms/${room}/poll?after=1000000000&device=phone`);
  let waiting = [poll(one), poll(two)];
  await wait(60); await say(b, one, "seen", "b-1"); await say(c, two, "seen", "c-1"); await Promise.all(waiting);
  await say(c, two, "seen", "c-2"); await say(b, one, "seen", "b-2");
  assert.deepEqual((await poll(one)).events.map((event) => event.payload.id), ["b-2"]);
  assert.deepEqual((await poll(two)).events.map((event) => event.payload.id), ["c-2"]);
});
