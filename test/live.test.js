import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";

/** Live voice and video on connections that are slow or break off for a moment. */
let server, base;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(who, path, { body, raw, method = body || raw ? "POST" : "GET", signal } = {}) {
  const response = await fetch(`${base}${path}`, { method, signal, body: raw ?? (body && JSON.stringify(body)), headers: who ? { authorization: `Bearer ${who.token}` } : {} });
  const data = Buffer.from(await response.arrayBuffer());
  let answer = {};
  try { answer = JSON.parse(data); } catch { /* not JSON */ }
  return { status: response.status, data, ...answer };
}
async function person(displayName) {
  const { user, session } = await call(null, "/v1/auth/dev", { body: { displayName } });
  return { id: user.id, token: session.accessToken };
}
async function pair() {
  const [a, b] = [await person("Ann"), await person("Ben")];
  const at = `/v1/rooms/${(await call(a, "/v1/rooms", { body: {} })).room.id}`;
  await call(b, "/v1/invites/accept", { body: { code: (await call(a, `${at}/invites`, { body: {} })).invite.code } });
  return { a, b, at };
}
const beat = (who, at, appState = "active") => call(who, "/v1/presence/heartbeat", { body: { roomId: at.split("/").at(-1), device: "phone", page: "talk", appState } });
const talk = (who, at, words = "words") => call(who, `${at}/live/chunk`, { raw: Buffer.from(words) });
const heard = async (who, at, after = 0) => (await call(who, `${at}/live/chunks?after=${after}`)).chunks.map((chunk) => Buffer.from(chunk.audio, "base64").toString());
const live = async (who, at) => (await call(who, `${at}/live`)).live.participants.length;
/** The app's stream of news, which says that the app is open. */
async function follow(who, at) {
  const link = new AbortController();
  await fetch(`${base}${at}/stream?after=999999&device=phone`, { headers: { authorization: `Bearer ${who.token}` }, signal: link.signal });
  return link;
}

/** One picture as the app packs it: size, complete or not, number, time, two empty parts, data. */
function picture(number, isKey, size = 10) {
  const data = Buffer.alloc(17 + size);
  data.writeUInt32BE(13 + size, 0);
  data[4] = isKey ? 1 : 0;
  data.writeUInt32BE(number, 5);
  return data;
}
const film = (who, at, ...pictures) => call(who, `${at}/call/chunk?kind=video`, { raw: Buffer.concat(pictures) });
async function watch(who, at, after, more = "") {
  const { data } = await call(who, `${at}/call/chunks?after=${after}${more}`), numbers = [];
  let seq = after;
  for (let spot = 0; spot < data.length;) {
    const size = data.readUInt32BE(spot), length = data.readUInt32BE(spot + 4 + size), part = data.subarray(spot + 8 + size, spot + 8 + size + length);
    seq = Math.max(seq, JSON.parse(data.subarray(spot + 4, spot + 4 + size)).seq);
    for (let k = 0; k < part.length; k += 4 + part.readUInt32BE(k)) numbers.push(part.readUInt32BE(k + 5));
    spot += 8 + size + length;
  }
  return { numbers, seq };
}

before(async () => {
  ({ server } = createApp({ dataDir: mkdtempSync(join(tmpdir(), "hugsper-live-")), reach: { key: "k" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });

test("live voice and video survive a short loss of the connection, but not a long one or a goodbye", async (t) => {
  const { goneAfterMs, liveGraceMs } = config;
  Object.assign(config, { goneAfterMs: 40, liveGraceMs: 500 });
  t.after(() => Object.assign(config, { goneAfterMs, liveGraceMs }));
  const { a, b, at } = await pair();
  const state = async () => (await call(b, at)).room.members.find((member) => member.id === a.id).presence.state;
  const inCall = async () => (await call(b, `${at}/call`)).people.length;
  const link = await follow(a, at);
  await beat(a, at);
  await call(a, `${at}/live/join`, { body: { device: "phone" } });
  await call(a, `${at}/call/join`, { body: { device: "phone" } });

  link.abort();
  await wait(150);
  // The others see that the person is away, but the conversation waits for them.
  assert.notEqual(await state(), "online");
  assert.deepEqual([await live(b, at), await inCall(), (await talk(a, at)).status], [1, 1, 201]);
  // Speaking and listening are enough to stay.
  for (let turn = 0; turn < 7; turn += 1) {
    await wait(100);
    await call(a, `${at}/live/chunks?after=0`);
    await call(a, `${at}/call/chunks?after=0`);
  }
  assert.deepEqual([await live(b, at), await inCall()], [1, 1]);

  const news = (await call(b, at)).room.revision;
  await wait(700);
  assert.deepEqual([await live(b, at), await inCall(), (await talk(a, at)).status], [0, 0, 409]);
  assert.deepEqual((await call(b, `${at}/events?after=${news}`)).events.map((event) => event.type).sort(), ["call.left", "live.left"]);

  // An app that says goodbye ends it at once, and a late piece of sound does not bring it back.
  await beat(a, at);
  await call(a, `${at}/live/join`, { body: { device: "phone" } });
  await beat(a, at, "inactive");
  assert.deepEqual([await live(b, at), (await talk(a, at)).status, await state() === "online"], [0, 409, false]);
});

test("someone whose connection broke off does not keep a new call from ringing", async (t) => {
  const { goneAfterMs } = config;
  config.goneAfterMs = 40;
  t.after(() => Object.assign(config, { goneAfterMs }));
  const { a, b, at } = await pair();
  const link = await follow(b, at);
  await beat(b, at);
  await call(b, `${at}/live/join`, { body: { device: "phone" } });
  await call(b, `${at}/call/join`, { body: { device: "phone" } });
  link.abort();
  await wait(150);
  const news = (await call(a, at)).room.revision;
  await call(a, `${at}/call/join`, { body: {} });
  await call(a, `${at}/live/join`, { body: {} });
  assert.deepEqual((await call(a, `${at}/events?after=${news}`)).events.map((event) => [event.type, event.payload.starts]), [["call.joined", true], ["live.joined", true]]);
});

test("a listener from before a restart of the server hears again", async () => {
  const { a, b, at } = await pair();
  await call(a, `${at}/live/join`, { body: {} });
  await talk(a, at, "after the restart");
  assert.deepEqual(await heard(b, at, 5_000), ["after the restart"]);
  assert.deepEqual(await heard(b, at, 1), []);
});

test("old pictures are left out for someone with a slow connection, up to the next complete one", async () => {
  const { a, b, at } = await pair();
  for (const who of [a, b]) await call(who, `${at}/call/join`, { body: { camera: true } });
  await film(a, at, picture(1, true), picture(2, false));
  const first = await watch(b, at, 0);
  assert.deepEqual(first.numbers, [1, 2]);
  await film(a, at, picture(3, false));
  await film(a, at, picture(4, true), picture(5, false));
  await wait(1_300);
  await film(a, at, picture(6, false));
  // Nothing recent is complete, so a complete picture is asked for and the rest would be useless.
  assert.deepEqual((await watch(b, at, first.seq)).numbers, []);
  assert.equal((await film(a, at, picture(7, false))).key, true);
  await film(a, at, picture(8, true), picture(9, false));
  await film(a, at, picture(10, false));
  const next = await watch(b, at, first.seq);
  assert.deepEqual(next.numbers, [8, 9, 10]);
  // Someone who keeps up gets everything.
  await film(a, at, picture(11, false));
  assert.deepEqual((await watch(b, at, next.seq)).numbers, [11]);
});

test("a complete picture is asked for once, not with every request", async () => {
  const { a, b, at } = await pair();
  for (const who of [a, b]) await call(who, `${at}/call/join`, { body: { camera: true } });
  await watch(b, at, 0);
  const asked = [];
  for (let number = 1; number < 5; number += 1) {
    asked.push((await film(a, at, picture(number, false))).key);
    await watch(b, at, number, "&key=1");
  }
  assert.deepEqual(asked, [true, false, false, false]);
  assert.equal((await call(a, `${at}/call`, { body: {} })).status, 404);
  // Asked again when nothing came of it, also for someone who is waiting.
  const waiting = watch(b, at, 4, "&key=1&wait=3000");
  await wait(1_050);
  assert.equal((await film(a, at, picture(4, false))).key, true);
  await waiting;
  // One that is already on its way counts.
  await wait(1_050);
  await film(a, at, picture(5, true));
  await watch(b, at, 5, "&key=1");
  assert.equal((await film(a, at, picture(6, false))).key, false);
});

test("the camera hears that the other side cannot keep up", async () => {
  const { a, b, at } = await pair();
  for (const who of [a, b]) await call(who, `${at}/call/join`, { body: { camera: true } });
  const send = async (number) => { const began = Date.now(); await film(a, at, picture(number, true)); return Date.now() - began; };
  assert.ok(await send(1) < 200);
  const { seq } = await watch(b, at, 0);
  // Still on the way to the other phone.
  assert.ok(await send(2) < 200);
  await wait(400);
  const slow = await send(3);
  assert.ok(slow > 550 && slow < 1_200, `answered after ${slow} ms`);
  // The answer comes as soon as the other phone is ready again.
  const answer = send(4);
  await wait(100);
  await watch(b, at, seq);
  assert.ok(await answer < 400);
  // Someone who left does not hold up anyone.
  await wait(400);
  await call(b, `${at}/call/leave`, { body: {} });
  assert.ok(await send(5) < 200);
});
