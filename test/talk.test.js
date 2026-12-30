import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";

/** The Talk page: sticky notes and the one thread. */
let server, base, db, dataDir;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const M4A = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A "), Buffer.alloc(200, 5)]);

async function call(who, path, body, { method = body === undefined ? "GET" : "POST", raw, type, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method, body: raw ?? (body ? JSON.stringify(body) : undefined),
    headers: { "content-type": type || "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...headers },
  });
  return { status: response.status, ...(await response.json().catch(() => ({}))) };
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
  return { a, b, room, at: `/v1/rooms/${room}` };
}
const draw = (who, at, noteId, type, more = {}) => call(who, `${at}/canvas`, { type, noteId, ...more });
const line = (who, at, noteId, strokeId) => draw(who, at, noteId, "stroke.begin", { strokeId, points: [[0.1, 0.1]] });
const ids = (content) => content.strokes.map((stroke) => stroke.id);
const on = async (who, noteId) => ids((await call(who, `/v1/stickies/${noteId}`)).note.content);
const listed = async (who, at) => (await call(who, `${at}/stickies`)).notes;
const canvas = async (who, at) => ids((await call(who, `${at}/canvas`)).canvas);
const events = async (who, at) => (await call(who, `${at}/events?after=0`)).events;
const count = (room) => db.prepare("SELECT count(*) AS count FROM events WHERE room_id = ? AND type LIKE 'stroke.%'").get(room).count;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "hugsper-talk-"));
  ({ server, db } = createApp({ dataDir, reach: { key: "k" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });

test("every note is a canvas of its own, with undo per person and note", async () => {
  const { a, b, room, at } = await pair();
  const one = (await call(a, `${at}/stickies`, { paper: "Sky" })).note, two = (await call(b, `${at}/stickies`, { paper: "Rose" })).note;
  assert.deepEqual([one.paper, one.createdBy, one.canvas, one.content], ["Sky", a.id, false, { strokes: [], stamps: [] }]);
  assert.equal((await call(a, `${at}/stickies`, { paper: "<b>" })).status, 400);
  await line(a, at, one.id, "a1");
  await line(b, at, one.id, "b1");
  await line(a, at, two.id, "a2");
  await draw(a, at, one.id, "undo");
  assert.deepEqual([await on(b, one.id), await on(b, two.id)], [["b1"], ["a2"]]);
  await draw(a, at, one.id, "redo");
  await draw(b, at, two.id, "clear");
  assert.deepEqual([await on(b, one.id), await on(b, two.id)], [["a1", "b1"], []]);
  // None of this reaches the canvas of old apps, and their lines reach no note.
  assert.deepEqual(await canvas(a, at), []);
  assert.ok((await events(a, at)).filter((event) => event.type === "stroke.begin").every((event) => [one.id, two.id].includes(event.payload.noteId)));
  assert.equal(count(room), 3);
});

test("the canvas from before is one note, and lines without a note are on it", async () => {
  const { a, b, at } = await pair();
  await line(a, at, undefined, "old");
  const [note] = await listed(b, at);
  assert.deepEqual([note.canvas, note.paper, note.createdBy, ids(note.content)], [true, "", a.id, ["old"]]);
  await line(b, at, note.id, "new");
  assert.deepEqual([await canvas(a, at), await on(a, note.id)], [["old", "new"], ["old", "new"]]);
  assert.equal((await listed(a, at)).length, 1);
  // Kept in the archive by an old app, it is no note any more, and stays readable.
  const { drawing } = await call(a, `${at}/drawings`, { title: "Kept" });
  assert.deepEqual(await listed(a, at), []);
  assert.deepEqual(ids((await call(b, `/v1/drawings/${drawing.id}`)).canvas), ["old", "new"]);
  await call(a, `/v1/drawings/${drawing.id}/open`, {});
  const [again] = await listed(a, at);
  assert.deepEqual([again.canvas, ids(again.content)], [true, ["old", "new"]]);
  // Deleted, it is gone, also from the archive.
  assert.equal((await remove(b, `/v1/stickies/${again.id}`)).status, 200);
  assert.equal((await call(a, `/v1/drawings/${drawing.id}`)).status, 404);
  assert.deepEqual([await canvas(a, at), await listed(a, at)], [[], []]);
  await line(a, at, undefined, "next");
  assert.deepEqual(await canvas(b, at), ["next"]);
});

test("a canvas from an older database becomes a note", async () => {
  const { a, room, at } = await pair();
  await line(a, at, undefined, "x");
  db.prepare("DELETE FROM stickies WHERE room_id = ?").run(room);
  const [note] = await listed(a, at);
  assert.deepEqual([note.canvas, note.createdBy, ids(note.content)], [true, a.id, ["x"]]);
  // An earlier server opens the database: it only meets a table and a column that it does not ask for.
  const plain = new DatabaseSync(join(dataDir, "hugsper.sqlite"));
  plain.prepare("INSERT INTO events (room_id, actor_id, type, payload, created_at) VALUES (?, ?, 'x', '{}', 0)").run(room, a.id);
  plain.prepare("DELETE FROM events WHERE type = 'x'").run();
  plain.close();
});

test("an empty note that both have closed goes away, and either can delete one", async () => {
  const { a, b, room, at } = await pair();
  const { note } = await call(a, `${at}/stickies`, { paper: "Lilac" });
  const close = (who) => call(who, `/v1/stickies/${note.id}/close`, {});
  assert.equal((await close(a)).removed, false);
  await call(b, `/v1/stickies/${note.id}/open`, {});
  await line(a, at, note.id, "s");
  assert.equal((await close(b)).removed, false);
  assert.equal((await close(a)).removed, false); // not empty
  await draw(b, at, note.id, "stroke.erase", { strokeId: "s" });
  assert.equal((await close(a)).removed, false); // Ben drew since closing
  assert.equal((await close(b)).removed, true);
  assert.equal(count(room), 0);
  assert.ok((await events(a, at)).some((event) => event.type === "sticky.removed" && event.payload.noteId === note.id));
  // Nothing comes back to a note that is gone.
  assert.equal((await line(a, at, note.id, "late")).status, 404);
  const other = (await call(a, `${at}/stickies`, { paper: "Mint" })).note;
  await line(a, at, other.id, "t");
  assert.equal((await remove(b, `/v1/stickies/${other.id}`)).status, 200);
  assert.equal((await call(a, `/v1/stickies/${other.id}`)).status, 404);
  assert.equal(count(room), 0);
});

test("rooms stay apart, and blocking counts", async () => {
  const { a, b, at } = await pair(), elsewhere = await pair();
  const { note } = await call(a, `${at}/stickies`, { paper: "Sky" });
  await call(a, `${at}/messages`, { text: "Hi" });
  const c = elsewhere.a;
  for (const [method, path] of [["GET", `${at}/stickies`], ["POST", `${at}/stickies`], ["GET", `${at}/thread`], ["GET", `/v1/stickies/${note.id}`], ["POST", `/v1/stickies/${note.id}/open`], ["POST", `/v1/stickies/${note.id}/close`], ["DELETE", `/v1/stickies/${note.id}`]]) {
    assert.equal((await call(c, path, method === "POST" ? { paper: "Sky" } : undefined, { method })).status, 403, `${method} ${path}`);
  }
  assert.equal((await line(c, elsewhere.at, note.id, "z")).status, 404);
  assert.equal((await call(b, "/v1/blocks", { userId: a.id })).status, 200);
  assert.deepEqual(await listed(b, at), []);
  assert.deepEqual((await call(b, `${at}/thread`)).items, []);
  assert.equal((await call(b, `/v1/stickies/${note.id}`)).status, 404);
  assert.equal((await call(b, `${at}/stickies`, { paper: "Sky" })).status, 403);
  assert.equal((await remove(b, `/v1/stickies/${note.id}`)).status, 404);
  assert.equal((await remove(a, `/v1/stickies/${note.id}`)).status, 403);
});

test("the thread holds everything in the order of time, in pages", async () => {
  const { a, b, at } = await pair();
  const media = (who) => call(who, `${at}/media`, { text: "Words" });
  const voice = (who, headers) => call(who, `${at}/voice`, undefined, { method: "POST", raw: M4A, type: "audio/mp4", headers: { "x-duration-ms": "900", ...headers } });
  await media(a);
  await voice(b);
  await voice(a, { "x-kind": "conversation", "x-recording": "0d9c1b2e-0000-4000-8000-000000000001" });
  await call(b, `${at}/stickies`, { paper: "Sky" });
  await call(a, `${at}/messages`, { text: "From the watch" });
  await call(b, `${at}/media?text=Picture`, undefined, { method: "POST", raw: PNG, type: "image/png" });
  // Several of the same millisecond must not be lost between two pages.
  db.prepare("UPDATE media SET created_at = 1000").run();
  db.prepare("UPDATE voice_clips SET created_at = 1000").run();
  const seen = [];
  let next = "";
  do {
    const page = await call(a, `${at}/thread?limit=2${next && `&before=${next}`}`);
    assert.equal(page.status, 200);
    seen.push(...page.items);
    next = page.next;
  } while (next);
  assert.deepEqual(seen.map((item) => item.kind).sort(), ["media", "media", "message", "sticky", "voice", "voice"]);
  assert.deepEqual(seen.map((item) => item.createdAt), seen.map((item) => item.createdAt).sort((x, y) => y - x));
  const by = (kind) => seen.find((item) => item.kind === kind);
  assert.deepEqual([by("sticky").note.paper, by("message").event.payload.text, by("voice").voice.authorName !== undefined], ["Sky", "From the watch", true]);
  assert.equal((await call(a, `${at}/thread?before=x`)).status, 400);
});

test("when an account goes, its lines and its empty notes go", async () => {
  const { a, b, room, at } = await pair();
  const mine = (await call(a, `${at}/stickies`, { paper: "Sky" })).note, ours = (await call(a, `${at}/stickies`, { paper: "Rose" })).note;
  await line(a, at, mine.id, "a1");
  await line(a, at, ours.id, "a2");
  await line(b, at, ours.id, "b2");
  await line(a, at, undefined, "a3");
  assert.equal((await remove(a, "/v1/me")).status, 200);
  const notes = await listed(b, at);
  assert.deepEqual(notes.map((note) => [note.id, note.createdBy, ids(note.content)]), [[ours.id, null, ["b2"]]]);
  assert.equal(db.prepare("SELECT count(*) AS count FROM events WHERE room_id = ? AND actor_id = ? AND type LIKE 'stroke.%'").get(room, a.id).count, 0);
});

test("words can be changed, and everything sent can be seen", async () => {
  const { a, b, at } = await pair();
  const { item } = await call(a, `${at}/media`, { text: "Teh" });
  const clip = await call(a, `${at}/voice`, undefined, { method: "POST", raw: M4A, type: "audio/mp4", headers: { "x-duration-ms": "900" } });
  const patch = (who, text) => call(who, `/v1/media/${item.id}`, { text }, { method: "PATCH" });
  assert.equal((await patch(b, "x")).status, 403);
  assert.equal((await patch(a, " ")).status, 400);
  assert.equal(typeof (await patch(a, "The")).item.editedAt, "number");
  const thread = (await call(b, `${at}/thread`)).items;
  assert.deepEqual(thread.map((one) => (one.media ?? one.voice).revision), [clip.event.revision, item.revision]);
  assert.equal(thread[1].media.text, "The");
  await call(b, `${at}/receipts`, { upTo: clip.event.revision, state: "seen" });
  assert.deepEqual((await call(a, `${at}/receipts`)).receipts.map((one) => [one.revision, one.state]), [[clip.event.revision, "seen"], [item.revision, "seen"]]);
});

test("a sent video is its maker's own, with a voice and marks", async () => {
  const { a, b, at } = await pair();
  const film = "1d9c1b2e-0000-4000-8000-000000000002";
  const start = (more) => call(a, `${at}/media/films`, { id: film, text: "Look", sent: true, voiceMs: 500, ...more });
  const part = (name, raw) => call(a, `${at}/media/films/${film}?part=${name}`, undefined, { method: "PUT", raw, type: "application/octet-stream" });
  assert.equal((await start({ durationMs: 200_000 })).status, 400);
  assert.equal((await start({ durationMs: 60_000 })).status, 201);
  await part("0", M4A);
  await part("voice", M4A);
  await part("marks", Buffer.from(JSON.stringify([{ kind: "line", at: 0, points: [[0.1, 0.1, 0]] }, { kind: "voice", at: 5 }])));
  const { item } = await call(a, `${at}/media/films/${film}`, {});
  assert.deepEqual([item.recorded, item.voiceMs, item.marked, item.text], [false, 500, true, "Look"]);
});
