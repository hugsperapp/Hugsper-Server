import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { runRetention } from "../src/retention.js";

/** GIFs in messages, the stickers of a room, and their sounds. */
let server, base, db, dataDir;
const DAY = 24 * 60 * 60_000;
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.from("two frames, exactly as they came")]);
const M4A = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A "), Buffer.alloc(200, 5)]);

function wav(ms) {
  const data = Buffer.alloc(44 + ms * 16);
  data.write("RIFF", 0, "latin1"); data.write("WAVEfmt ", 8, "latin1"); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22); data.writeUInt32LE(8_000, 24); data.writeUInt32LE(16_000, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36, "latin1");
  return data;
}
async function call(who, path, body, { method = body === undefined ? "GET" : "POST", raw, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, { method, body: raw ?? (body ? JSON.stringify(body) : undefined), headers: { "content-type": "application/json", authorization: `Bearer ${who.token}`, ...headers } });
  const data = Buffer.from(await response.arrayBuffer());
  let answer = {};
  try { answer = JSON.parse(data.toString()); } catch { /* not JSON */ }
  return { status: response.status, type: response.headers.get("content-type"), data, ...answer };
}
async function person(name) {
  const { user, session } = await call({ token: "" }, "/v1/auth/dev", { displayName: name });
  return { id: user.id, token: session.accessToken };
}
async function pair() {
  const [a, b] = [await person("Ann"), await person("Ben")];
  const room = (await call(a, "/v1/rooms", {})).room.id;
  const { invite } = await call(a, `/v1/rooms/${room}/invites`, {});
  assert.equal((await call(b, "/v1/invites/accept", { code: invite.code })).status, 200);
  return { a, b, room };
}
const upload = (who, room, page = "none", data = GIF) => call(who, `/v1/rooms/${room}/stickers`, undefined, { method: "POST", raw: data, headers: page ? { "x-sticker-page": page } : {} });
const shelf = async (who, room) => (await call(who, `/v1/rooms/${room}/stickers`)).stickers.map((sticker) => sticker.id);
const say = async (who, room, id) => (await call(who, `/v1/rooms/${room}/messages`, { art: `sticker:${id}` })).event;
const get = (who, id, part = "") => call(who, `/v1/stickers/${id}${part}`);
const keep = (who, id) => call(who, `/v1/stickers/${id}`, { own: true }, { method: "PATCH" });
const remove = (who, path) => call(who, path, undefined, { method: "DELETE", headers: { "x-sticker-page": "own" } });
const files = (id) => readdirSync(join(dataDir, "stickers")).filter((name) => name.includes(id)).sort();

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "hugsper-stickers-"));
  ({ server, db } = createApp({ dataDir, reach: { key: "k" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });

test("a GIF in a message is on nobody's page until someone adds it, and stays byte for byte", async () => {
  const { a, b, room } = await pair();
  const { sticker } = await upload(a, room);
  assert.deepEqual([sticker.own, sticker.animated, await shelf(a, room), await shelf(b, room)], [false, true, [], []]);
  await say(a, room, sticker.id);
  assert.ok((await get(b, sticker.id)).data.equals(GIF));
  const kept = await keep(b, sticker.id);
  assert.deepEqual([kept.status, kept.sticker.own, (await get(a, sticker.id, "/about")).sticker.own], [200, true, false]);
  assert.deepEqual([await shelf(a, room), await shelf(b, room)], [[], [sticker.id]]);
  assert.equal((await call(b, `/v1/stickers/${sticker.id}`, { own: false }, { method: "PATCH" })).status, 400);
  // An app asks before it sends something large, because a refusal in the middle of it does not always arrive.
  assert.equal((await call(a, `/v1/rooms/${room}/stickers`)).maxBytes, config.stickerMaxBytes);
  // Nobody hears what the other person keeps.
  const news = async (who) => (await call(who, `/v1/rooms/${room}/events?after=0`)).events.filter((event) => event.type === "stickers.changed").length;
  assert.deepEqual([await news(a), await news(b)], [0, 1]);
  const own = (await upload(a, room, "own")).sticker.id;
  assert.deepEqual([await shelf(a, room), await shelf(b, room)], [[own], [sticker.id]]);
});

test("for an earlier app the stickers belong to both", async () => {
  const { a, b, room } = await pair();
  const { id } = (await upload(a, room, null)).sticker;
  assert.deepEqual([await shelf(a, room), await shelf(b, room)], [[id], [id]]);
  await call(b, "/v1/circle", { places: [{ art: `sticker:${id}` }] }, { method: "PUT" });
  await call(a, `/v1/stickers/${id}`, undefined, { method: "DELETE" });
  assert.deepEqual([await shelf(b, room), (await call(b, "/v1/circle")).places[0], (await get(b, id)).status], [[], null, 404]);
});

test("a deleted message leaves the sticker, and a removed sticker leaves the message", async () => {
  const { a, b, room } = await pair();
  const { id } = (await upload(a, room)).sticker;
  const first = await say(a, room, id);
  await keep(a, id);
  await keep(b, id);
  assert.equal((await remove(b, `/v1/rooms/${room}/messages/${first.revision}`)).status, 200);
  assert.equal((await get(a, id)).status, 200);
  const second = await say(b, room, id), third = await say(a, room, id);
  assert.equal((await remove(a, `/v1/stickers/${id}`)).status, 200);
  assert.deepEqual([await shelf(a, room), await shelf(b, room)], [[], [id]]);
  await remove(b, `/v1/stickers/${id}`);
  assert.equal((await get(b, id)).status, 200);
  await remove(a, `/v1/rooms/${room}/messages/${second.revision}`);
  assert.equal((await get(b, id)).status, 200);
  // With the last message it is gone for good, also from the disk.
  await remove(a, `/v1/rooms/${room}/messages/${third.revision}`);
  assert.equal((await get(b, id)).status, 404);
  assert.deepEqual(files(id), []);
});

test("a sticker on a drawing or in a circle stays there, and one that was never sent goes after a day", async () => {
  const { a, room } = await pair();
  const [drawn, placed, unsent] = [(await upload(a, room)).sticker.id, (await upload(a, room)).sticker.id, (await upload(a, room)).sticker.id];
  assert.equal((await call(a, `/v1/rooms/${room}/canvas`, { type: "stamp", stampId: "s1", emoji: `sticker:${drawn}`, x: 0.5, y: 0.5, scale: 1, rotation: 0, stretchX: 1, stretchY: 1 })).status, 201);
  assert.ok((await call(a, `/v1/rooms/${room}/canvas`)).data.includes(drawn));
  await call(a, "/v1/circle", { places: [{ art: `sticker:${placed}` }] }, { method: "PUT" });
  runRetention(db, dataDir, Date.now() + DAY / 2);
  assert.equal((await get(a, unsent)).status, 200);
  db.prepare("UPDATE stickers SET created_at = created_at - ? WHERE room_id = ?").run(2 * DAY, room);
  runRetention(db, dataDir);
  assert.deepEqual([(await get(a, unsent)).status, files(unsent), (await get(a, drawn)).status, (await get(a, placed)).status], [404, [], 200, 200]);
});

test("a sound travels with the sticker, and what was sent before stays without it", async () => {
  const { a, b, room } = await pair();
  const { id } = (await upload(a, room, null)).sticker;
  const before = await say(a, room, id);
  assert.equal("stickerMs" in before.payload, false);
  await call(b, "/v1/circle", { places: [{ art: `sticker:${id}` }] }, { method: "PUT" });
  const sound = (who, of, raw, ms) => call(who, `/v1/stickers/${of}/sound`, undefined, { method: "POST", raw, headers: ms ? { "x-duration-ms": String(ms) } : {} });
  for (const [raw, ms] of [[Buffer.from("no sound at all"), 900], [M4A, 19_000], [M4A, 0], [wav(16_000), 0]]) assert.equal((await sound(a, id, raw, ms)).status, 400);
  const loud = (await sound(b, id, M4A, 1_200)).sticker;
  assert.notEqual(loud.id, id);
  assert.deepEqual([loud.soundMs, await shelf(a, room), await shelf(b, room)], [1_200, [id], [loud.id]]);
  assert.deepEqual((await say(b, room, loud.id)).payload, { text: "", art: `sticker:${loud.id}`, haptic: null, stickerMs: 1_200 });
  const heard = await get(a, loud.id, "/sound");
  assert.deepEqual([heard.type, heard.data.equals(M4A), (await get(a, loud.id)).data.equals(GIF)], ["audio/mp4", true, true]);
  assert.deepEqual([(await get(a, id)).status, (await get(a, id, "/sound")).status], [200, 404]);
  assert.equal((await call(b, "/v1/circle")).places[0].art, `sticker:${loud.id}`);
  // The sound comes along when the other person adds it.
  assert.equal((await keep(a, loud.id)).sticker.soundMs, 1_200);
  const tuned = (await sound(b, loud.id, wav(1_000))).sticker;
  assert.deepEqual([tuned.soundMs, (await get(a, tuned.id, "/sound")).type], [1_000, "audio/wav"]);
  const quiet = (await sound(b, tuned.id, Buffer.alloc(0))).sticker;
  assert.deepEqual(["soundMs" in quiet, await shelf(b, room), files(tuned.id)], [false, [quiet.id], []]);
});

const giveSound = (who, id, raw, { ms, page } = {}) => call(who, `/v1/stickers/${id}/sound`, undefined, { method: "POST", raw, headers: { ...(ms ? { "x-duration-ms": String(ms) } : {}), ...(page ? { "x-sticker-page": page } : {}) } });
const speak = async (who, byte = 7, ms = 900) => (await call(who, "/v1/sounds", undefined, { method: "POST", raw: Buffer.concat([M4A, Buffer.alloc(50, byte)]), headers: { "x-duration-ms": String(ms) } })).voice;
const place = async (who, ...places) => (await call(who, "/v1/circle", { places }, { method: "PUT" })).places;
const circle = async (who) => (await call(who, "/v1/circle")).places;
const send = (who, room, message) => call(who, `/v1/rooms/${room}/messages`, message);
const bare = (art) => art.slice(8);

test("a sticker with a sound brings it into the circle and from there to the other person", async () => {
  const { a, b, room } = await pair();
  const { id } = (await upload(a, room, "own")).sticker;
  const loud = (await giveSound(a, id, M4A, { ms: 1_200 })).sticker.id;
  const [first] = await place(a, { art: `sticker:${loud}` });
  assert.deepEqual([first.stickerMs, first.voice], [1_200, undefined]);
  const { payload } = (await send(a, room, first)).event;
  assert.deepEqual([payload.art, payload.stickerMs], [`sticker:${loud}`, 1_200]);
  assert.ok((await get(b, loud, "/sound")).data.equals(M4A));
  // Words for this message come before the sound of the sticker. Only one is named, so only one is heard.
  const voice = await speak(a);
  const [spoken] = await place(a, { art: `sticker:${loud}`, voice });
  assert.deepEqual([spoken.voice, "stickerMs" in spoken, spoken.art], [voice, false, `sticker:${loud}`]);
  const both = (await send(a, room, spoken)).event.payload;
  assert.deepEqual([both.voice, "stickerMs" in both], [voice, false]);
  // Without the words, its own sound is back.
  assert.equal((await place(a, { art: `sticker:${loud}` }))[0].stickerMs, 1_200);
});

test("an app that still knows the sticker without its new sound sends the one with it", async () => {
  const { a, b, room } = await pair();
  const { id } = (await upload(a, room, "own")).sticker;
  await place(a, { art: `sticker:${id}` }, null);
  const second = (await giveSound(a, (await giveSound(a, id, wav(500))).sticker.id, wav(900))).sticker.id;
  assert.equal((await get(a, id)).status, 404);
  assert.deepEqual((await send(a, room, { art: `sticker:${id}` })).event.payload, { text: "", art: `sticker:${second}`, haptic: null, stickerMs: 900 });
  assert.equal((await place(a, { art: `sticker:${id}` }, { text: "Hi" }))[0].art, `sticker:${second}`);
  // Only for the person whose page it is on.
  assert.equal((await send(b, room, { art: `sticker:${id}` })).status, 400);
  // One that was sent before stays as it was, and is itself again when it is taken back.
  const quiet = (await upload(a, room, "own")).sticker.id;
  const sent = await say(a, room, quiet);
  const changed = (await giveSound(a, quiet, wav(700))).sticker.id;
  assert.equal((await place(a, { art: `sticker:${quiet}` }))[0].art, `sticker:${changed}`);
  assert.equal((await call(b, `/v1/rooms/${room}/events?after=0`)).events.find((event) => event.revision === sent.revision).payload.art, `sticker:${quiet}`);
  await keep(a, quiet);
  assert.equal((await place(a, { art: `sticker:${quiet}` }))[0].art, `sticker:${quiet}`);
});

test("words recorded for a place are the sound of its sticker too", async () => {
  const { a, b, room } = await pair();
  const { id } = (await upload(a, room, "own")).sticker, voice = await speak(a);
  const before = await say(a, room, id);
  const [made] = await place(a, { art: `sticker:${id}`, voice });
  const now = bare(made.art);
  assert.deepEqual([made.voice, now === id, await shelf(a, room)], [voice, false, [now]]);
  assert.equal((await call(a, `/v1/rooms/${room}/stickers`)).stickers[0].soundMs, 900);
  assert.equal((await say(a, room, now)).payload.stickerMs, 900);
  assert.equal((await get(b, now, "/sound")).data.at(-1), 7);
  assert.equal("stickerMs" in before.payload, false);
  assert.equal((await get(b, id, "/sound")).status, 404);
  // Looking again changes nothing.
  assert.deepEqual([(await circle(a))[0].art, (await circle(a))[0].art], [made.art, made.art]);
  // New words, new sound. What was sent keeps the first one.
  const [next] = await place(a, { ...made, voice: await speak(a, 9, 800) });
  assert.notEqual(next.art, made.art);
  assert.deepEqual([(await get(b, bare(next.art), "/sound")).data.at(-1), (await get(b, now, "/sound")).data.at(-1)], [9, 7]);
  // Taken away on purpose, it does not come back. The place keeps its words.
  const quiet = (await giveSound(a, bare(next.art), Buffer.alloc(0))).sticker.id;
  const [last] = await circle(a);
  assert.deepEqual([last.art, last.voice, await shelf(a, room), "soundMs" in (await get(a, quiet, "/about")).sticker], [`sticker:${quiet}`, next.voice, [quiet], false]);
  // Two places with the same picture and different words do not take it from each other.
  const twice = (await upload(a, room, "own")).sticker.id;
  const [one, two] = await place(a, { art: `sticker:${twice}`, voice: await speak(a) }, { art: `sticker:${twice}`, voice: await speak(a, 9) });
  assert.equal(one.art, two.art);
  assert.deepEqual((await circle(a)).slice(0, 2), [one, two]);
});

test("a kept sticker sounds as it was heard, for these two and for nobody else", async () => {
  const { a, b, room } = await pair();
  const other = await pair();
  const c = await person("Cleo");
  const second = (await call(a, "/v1/rooms", {})).room.id;
  const { invite } = await call(a, `/v1/rooms/${second}/invites`, {});
  await call(c, "/v1/invites/accept", { code: invite.code });
  // On nobody's page, so the place does not change it.
  const { id } = (await upload(a, room)).sticker, voice = await speak(a);
  const { event } = await send(a, room, { art: `sticker:${id}`, voice });
  const heard = (who) => call(who, `/v1/stickers/${id}`, { own: true, message: event.revision }, { method: "PATCH" });
  const kept = (await heard(b)).sticker;
  assert.notEqual(kept.id, id);
  assert.deepEqual([kept.soundMs, kept.ownerId, await shelf(b, room), await shelf(a, room)], [900, a.id, [kept.id], []]);
  assert.equal((await heard(b)).sticker.id, kept.id);
  assert.equal((await say(b, room, kept.id)).payload.stickerMs, 900);
  assert.equal((await get(a, kept.id, "/sound")).data.at(-1), 7);
  // An earlier app does not name the message, and gets the picture alone. Another message changes nothing either.
  assert.equal((await keep(a, id)).sticker.id, id);
  const elsewhere = (await send(a, second, { text: "Hi", voice })).event;
  assert.equal((await call(a, `/v1/stickers/${id}`, { own: true, message: elsewhere.revision }, { method: "PATCH" })).sticker.id, id);
  // The other room of the same person, and strangers.
  for (const who of [c, other.a]) {
    for (const part of ["", "/about", "/sound"]) assert.notEqual((await get(who, kept.id, part)).status, 200);
    assert.notEqual((await call(who, `/v1/stickers/${kept.id}`, { own: true, message: event.revision }, { method: "PATCH" })).status, 200);
    assert.notEqual((await giveSound(who, kept.id, wav(500), { page: "none" })).status, 201);
  }
  assert.equal((await send(a, second, { art: `sticker:${kept.id}` })).status, 400);
  // Deleted for both, the words cannot be heard here any more. What someone keeps stays with them.
  const hears = async (who) => (await call(who, `/v1/sounds/${voice}`)).status;
  assert.deepEqual([await hears(b), await hears(c), await hears(other.a)], [200, 200, 404]);
  await remove(b, `/v1/rooms/${room}/messages/${event.revision}`);
  assert.deepEqual([await hears(b), await hears(c), await hears(a), (await get(b, kept.id, "/sound")).status], [404, 200, 200, 200]);
  // It goes with the account of whoever spoke.
  await remove(a, "/v1/me");
  assert.deepEqual([(await get(b, kept.id)).status, files(kept.id)], [404, []]);
});

test("a sound recorded while writing goes with the message and onto no page", async () => {
  const { a, b, room } = await pair();
  const { id } = (await upload(a, room)).sticker;
  const { status, sticker } = await giveSound(a, id, M4A, { ms: 1_500, page: "none" });
  assert.deepEqual([status, sticker.own, sticker.soundMs, await shelf(a, room), files(id)], [201, false, 1_500, [], []]);
  const message = await say(a, room, sticker.id);
  assert.equal(message.payload.stickerMs, 1_500);
  // Kept by either, it has its sound.
  assert.deepEqual([(await keep(a, sticker.id)).sticker.soundMs, (await keep(b, sticker.id)).sticker.soundMs], [1_500, 1_500]);
  for (const who of [a, b]) await remove(who, `/v1/stickers/${sticker.id}`);
  await remove(b, `/v1/rooms/${room}/messages/${message.revision}`);
  assert.deepEqual([files(sticker.id), (await get(a, sticker.id, "/sound")).status], [[], 404]);
  // On the own page it changes there.
  const own = (await upload(a, room, "own")).sticker.id;
  const louder = (await giveSound(a, own, wav(600), { page: "none" })).sticker;
  assert.deepEqual([louder.own, await shelf(a, room)], [true, [louder.id]]);
});

test("a page can be full while messages still take pictures, and the account takes its files along", async () => {
  const { a, b, room } = await pair();
  const most = config.stickersPerPage;
  config.stickersPerPage = 1;
  try {
    const kept = (await upload(a, room, "own")).sticker.id;
    assert.deepEqual([(await upload(a, room, "own")).status, (await upload(b, room, null)).status], [409, 409]);
    const { id } = (await upload(b, room)).sticker;
    assert.deepEqual([(await keep(a, id)).status, (await keep(b, id)).status], [409, 200]);
    // A new sound takes the place of the old one, so that needs no room.
    const loud = (await call(a, `/v1/stickers/${kept}/sound`, undefined, { method: "POST", raw: wav(500) })).sticker.id;
    assert.deepEqual(files(loud), [loud, `${loud}.sound`]);
    await remove(a, "/v1/me");
    assert.deepEqual([files(loud), files(id)], [[], [id]]);
  } finally { config.stickersPerPage = most; }
});

test("stickers from an earlier server stay with both", async () => {
  const { a, b, room } = await pair();
  const id = randomUUID();
  db.prepare("INSERT INTO stickers (id, room_id, owner_id, type, created_at) VALUES (?, ?, ?, 'image/gif', ?)").run(id, room, a.id, Date.now());
  openDatabase(dataDir).close();
  assert.deepEqual([await shelf(a, room), await shelf(b, room)], [[id], [id]]);
  await remove(b, `/v1/stickers/${id}`);
  openDatabase(dataDir).close();
  assert.deepEqual([await shelf(a, room), await shelf(b, room)], [[id], []]);
});
