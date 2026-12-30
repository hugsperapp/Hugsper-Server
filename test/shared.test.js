import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";

/** All that was shared, by kind and by the space it takes. */
let server, base, db, dataDir;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (size) => Buffer.concat([Buffer.from(PNG), Buffer.alloc(size, 7)]);
const m4a = (size) => Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A "), Buffer.alloc(size, 5)]);

async function call(who, path, body, { method = body === undefined ? "GET" : "POST", raw, type, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method, body: raw ?? (body ? JSON.stringify(body) : undefined),
    headers: { "content-type": type || "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...headers },
  });
  return { status: response.status, ...(await response.json()) };
}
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
const picture = async (who, at, size) => (await call(who, `${at}/media`, undefined, { method: "POST", raw: png(size), type: "image/png" })).item.id;
const spoken = async (who, at, size, kind) => (await call(who, `${at}/voice`, undefined, { method: "POST", raw: m4a(size), type: "audio/mp4", headers: { "x-duration-ms": "900", ...(kind ? { "x-kind": kind, "x-recording": randomUUID() } : {}) } })).voice.id;
async function film(who, at, parts) {
  const { id } = await call(who, `${at}/media/films`, { id: randomUUID(), width: 1, height: 1, durationMs: 1, voiceMs: 5, sent: true });
  for (const [part, raw] of Object.entries(parts)) assert.equal((await call(who, `${at}/media/films/${id}?part=${part}`, undefined, { method: "PUT", raw })).status, 200);
  assert.equal((await call(who, `${at}/media/films/${id}`, {})).status, 201);
  return id;
}
const ids = (answer) => answer.items.map((item) => (item.media ?? item.voice).id);
const list = (who, at, query) => call(who, `${at}/shared?${query}`);
const onDisk = (id) => readdirSync(dataDir, { recursive: true }).map(String).filter((name) => name.includes(id)).reduce((sum, name) => sum + statSync(join(dataDir, name)).size, 0);

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "hugsper-shared-"));
  ({ server, db } = createApp({ dataDir, reach: { key: "k" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test("the largest come first over all pages, and nothing is there twice or missing", async () => {
  const { a, b, at } = await pair();
  // The oldest is the largest, and some are the same size.
  const sizes = [90_000, 5_000, 5_000, 5_000, 40_000, 100, 70_000];
  const made = [];
  for (const [index, size] of sizes.entries()) made.push(await picture(index % 2 ? a : b, at, size));
  db.prepare("UPDATE media SET created_at = 1000 WHERE id IN (?, ?)").run(made[1], made[2]);
  await call(a, `${at}/media`, { text: "only words" });
  for (const sort of ["largest", "newest"]) {
    const found = [];
    let next = null;
    do {
      const page = await list(b, at, `kind=photos&sort=${sort}&limit=2${next ? `&before=${next}` : ""}`);
      assert.equal(page.status, 200);
      assert.deepEqual([page.count, page.unmeasured], [7, 0]);
      found.push(...page.items);
      next = page.next;
    } while (next);
    assert.equal(new Set(found.map((item) => item.media.id)).size, 7);
    const order = found.map((item) => (sort === "largest" ? item.bytes : item.createdAt));
    assert.deepEqual(order, order.toSorted((x, y) => y - x));
    if (sort === "largest") assert.deepEqual([found[0].media.id, found.at(-1).media.id], [made[0], made[5]]);
  }
});

test("a size counts every file that belongs to it, and the sums fit", async () => {
  const { a, at } = await pair();
  const plain = await film(a, at, { 0: Buffer.alloc(3_000), 1: Buffer.alloc(2_000) });
  const full = await film(a, at, { 0: Buffer.alloc(3_000), poster: png(500), voice: m4a(700) });
  const marked = await film(a, at, { 0: Buffer.alloc(3_000), marks: Buffer.from(JSON.stringify([{ kind: "tap", at: 5, force: 1 }])) });
  const voice = await spoken(a, at, 900), talk = await spoken(a, at, 2_000, "conversation"), photo = await picture(a, at, 400);
  const videos = await list(a, at, "kind=videos&sort=largest"), voices = await list(a, at, "kind=voice&sort=largest"), photos = await list(a, at, "kind=photos");
  const size = (answer, id) => answer.items.find((item) => (item.media ?? item.voice).id === id).bytes;
  assert.equal(size(videos, plain), onDisk(plain));
  assert.equal(size(videos, full), onDisk(full));
  assert.equal(size(videos, marked), onDisk(marked) + db.prepare("SELECT length(marks) AS n FROM media WHERE id = ?").get(marked).n);
  assert.deepEqual([ids(voices), size(voices, voice), size(voices, talk)], [[talk, voice], onDisk(voice), onDisk(talk)]);
  assert.equal(voices.items[0].voice.authorName, "Ann");
  assert.equal(videos.bytes, videos.items.reduce((sum, item) => sum + item.bytes, 0));
  assert.equal(photos.allBytes, videos.bytes + voices.bytes + onDisk(photo));
});

test("a missing file has no size, never zero, and comes last", async () => {
  const { a, at } = await pair();
  const small = await picture(a, at, 100), lost = await picture(a, at, 9_000);
  rmSync(join(dataDir, "media", lost));
  const answer = await list(a, at, "kind=photos&sort=largest&limit=1");
  assert.deepEqual([ids(answer), answer.count, answer.unmeasured, answer.bytes], [[small], 2, 1, onDisk(small)]);
  const rest = await list(a, at, `kind=photos&sort=largest&before=${answer.next}`);
  assert.deepEqual([ids(rest), rest.items[0].bytes, rest.next], [[lost], null, null]);
  await call(a, `/v1/media/${small}`, undefined, { method: "DELETE" });
  assert.equal((await list(a, at, "kind=photos")).bytes, null);
  // Nothing at all is really zero.
  const none = await list(a, at, "kind=videos");
  assert.deepEqual([none.items, none.count, none.bytes], [[], 0, 0]);
});

test("what was deleted between two pages leaves no gap", async () => {
  const { a, b, at } = await pair();
  const made = [];
  for (const size of [500, 400, 300, 200, 100]) made.push(await picture(a, at, size));
  const first = await list(a, at, "kind=photos&sort=largest&limit=2");
  // Also the one the next page starts after.
  for (const id of [made[0], made[1], made[3]]) assert.equal((await call(b, `/v1/media/${id}`, undefined, { method: "DELETE" })).status, 200);
  const second = await list(a, at, `kind=photos&sort=largest&limit=2&before=${first.next}`);
  assert.deepEqual([ids(second), second.next, second.count], [[made[2], made[4]], null, 2]);
});

test("only for the two, not from someone blocked, and only for good questions", async () => {
  const { a, b, at } = await pair(), eve = await person("Eve");
  const mine = await picture(a, at, 100);
  await picture(b, at, 100);
  assert.equal((await list(eve, at, "kind=photos")).status, 403);
  for (const query of ["", "kind=words", "kind=photos&sort=smallest", "kind=photos&before=x"]) assert.equal((await list(a, at, query)).status, 400, query);
  assert.equal((await list(a, at, "kind=photos")).count, 2);
  db.prepare("INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, 1)").run(b.id, a.id);
  const left = await list(a, at, "kind=photos");
  assert.deepEqual([ids(left), left.count, left.allBytes], [[mine], 1, onDisk(mine)]);
});

test("thousands of entries do not hold up the server", async () => {
  const { a, room, at } = await pair();
  const one = await picture(a, at, 100), add = db.prepare("INSERT INTO voice_clips (id, room_id, author_id, duration_ms, path, created_at, kind) VALUES (?, ?, ?, 900, ?, ?, 'conversation')");
  const path = join(dataDir, "media", one);
  db.exec("BEGIN");
  for (let index = 0; index < 5_000; index += 1) add.run(randomUUID(), room, a.id, path, index);
  db.exec("COMMIT");
  const times = [];
  for (let round = 0; round < 2; round += 1) {
    const start = performance.now();
    const answer = await list(a, at, "kind=voice&sort=largest");
    times.push(performance.now() - start);
    assert.deepEqual([answer.count, answer.items.length, answer.unmeasured], [5_000, 60, 0]);
  }
  // Generous, because the checks also run on slow computers.
  assert.ok(times[0] < 5_000 && times[1] < 1_000, `took ${times.map(Math.round)} ms`);
});
