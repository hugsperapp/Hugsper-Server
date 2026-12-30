import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { openDatabase } from "../src/db.js";
import { countRecordings } from "../src/recordings.js";
import { runRetention } from "../src/retention.js";

/** What an earlier version recorded stays until somebody deletes it on purpose. Nothing new can come. */
const script = fileURLToPath(new URL("../src/recordings.js", import.meta.url));
const DAY = 24 * 60 * 60_000, LOST = "11111111-2222-4333-8444-555555555555";
let server, db, base, dataDir, ann, ben, room;

async function call(who, path, body, method = body ? "POST" : "GET") {
  const response = await fetch(`${base}${path}`, { method, body: body && JSON.stringify(body), headers: who ? { authorization: `Bearer ${who.token}` } : {} });
  return { status: response.status, ...await response.json().catch(() => ({})) };
}
async function person(displayName) {
  const { user, session } = await call(null, "/v1/auth/dev", { displayName });
  return { id: user.id, token: session.accessToken };
}
const step = (...wish) => spawnSync(process.execPath, [script, ...wish], { env: { ...process.env, DATA_DIR: dataDir }, encoding: "utf8" });
const open = async () => {
  ({ server, db } = createApp({ dataDir, reach: { key: "k" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
};
const close = () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); };

/** A recording as the earlier version left it. */
function record(id, owner, practice = 0) {
  const at = Date.now() - 3 * DAY;
  db.prepare("INSERT INTO sos (id, user_id, viewers, practice, started_at, last_at) VALUES (?, ?, '[]', ?, ?, ?)").run(id, owner.id, practice, at, at);
  db.prepare("INSERT INTO sos_segments VALUES (?, 'mic', 0, 1, 0, ?), (?, 'mic', 1, 0, 1000, ?)").run(id, at, id, at);
  db.prepare("INSERT INTO sos_places VALUES (?, 'sealed', ?)").run(id, at);
  mkdirSync(join(dataDir, "sos", id), { recursive: true });
  for (const name of ["mic-0.m4s", "mic-1.m4s"]) writeFileSync(join(dataDir, "sos", id, name), "sound");
  utimesSync(join(dataDir, "sos", id), at / 1000, at / 1000);
  db.prepare("INSERT INTO events (room_id, actor_id, type, payload, created_at) VALUES (?, ?, 'sos.started', ?, ?)").run(room, owner.id, db.seal("{}"), at);
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "hugsper-recordings-"));
  openDatabase(dataDir).exec(`
    CREATE TABLE sos (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, viewers TEXT NOT NULL, practice INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, last_at INTEGER NOT NULL, ended_at INTEGER);
    CREATE TABLE sos_segments (sos_id TEXT NOT NULL REFERENCES sos(id) ON DELETE CASCADE, track TEXT, seq INTEGER, head INTEGER, ms INTEGER, at INTEGER);
    CREATE TABLE sos_places (sos_id TEXT NOT NULL REFERENCES sos(id) ON DELETE CASCADE, place TEXT, at INTEGER);
    CREATE TABLE sos_felt (sos_id TEXT NOT NULL REFERENCES sos(id) ON DELETE CASCADE, phrase TEXT, sent_at INTEGER);
    CREATE TABLE sos_contacts (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, viewers TEXT NOT NULL);
  `);
  await open();
  [ann, ben] = [await person("Ann"), await person("Ben")];
  room = (await call(ann, "/v1/rooms", {})).room.id;
  await call(ben, "/v1/invites/accept", { code: (await call(ann, `/v1/rooms/${room}/invites`, {})).invite.code });
  db.prepare("UPDATE users SET created_at = ?").run(Date.now() - 9 * DAY);
  db.prepare("INSERT INTO sos_contacts VALUES (?, '[]')").run(ann.id);
  for (const [id, who, practice] of [["one", ann, 0], ["two", ann, 1], ["three", ben, 0]]) record(id, who, practice);
  mkdirSync(join(dataDir, "sos", LOST));
  utimesSync(join(dataDir, "sos", LOST), 1, (Date.now() - 3 * DAY) / 1000);
});
after(close);

test("nothing can be recorded, watched, or alarmed any more", async () => {
  for (const [method, path] of [["GET", ""], ["POST", ""], ["GET", "/contacts"], ["PUT", "/contacts"], ["GET", "/one"], ["DELETE", "/one"], ["GET", "/one/ticket"], ["POST", "/one/segment?track=mic&seq=2"], ["POST", "/one/place"], ["POST", "/one/end"], ["POST", "/one/declined"]]) {
    assert.equal((await call(ann, `/v1/safety${path}`, method === "GET" || method === "DELETE" ? undefined : {}, method)).status, 404, `${method} ${path}`);
  }
  assert.equal((await call(ann, "/v1/safety-stream/x/mic.m3u8")).status, 404);
  assert.doesNotMatch((await call(ann, "/v1/privacy")).summary, /safety/i);
});

test("recordings stay through a start and the hourly cleaning", async () => {
  const before = countRecordings(db, dataDir);
  assert.deepEqual(before, { recordings: 3, pieces: 6, places: 3, touches: 0, contacts: 1, practices: 1, people: 2, events: 3, files: 6, megabytes: 0 });
  await close();
  await open();
  runRetention(db, dataDir);
  assert.deepEqual(countRecordings(db, dataDir), before);
  assert.ok(existsSync(join(dataDir, "sos", LOST)));
});

test("they go with the account of the person who made them, and with nobody else's", async () => {
  assert.equal((await call(ben, "/v1/me", undefined, "DELETE")).status, 200);
  assert.ok(!existsSync(join(dataDir, "sos", "three")) && existsSync(join(dataDir, "sos", "one", "mic-1.m4s")));
  const { recordings, pieces, files } = countRecordings(db, dataDir);
  assert.deepEqual([recordings, pieces, files], [2, 4, 4]);
});

test("they are deleted only by the step for it, with the right number, and nothing else is", async () => {
  await call(ann, "/v1/safety/outside", {});
  const { topic } = await call(ann, "/v1/safety/outside");
  await call(ann, `/v1/rooms/${room}/reactions`, { kind: "kiss" });
  const others = () => ["users", "rooms", "sos_outside"].map((table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n).concat(db.prepare("SELECT count(*) AS n FROM events WHERE type NOT LIKE 'sos.%'").get().n);
  const [before, rest] = [countRecordings(db, dataDir), others()];
  const look = step();
  assert.equal(look.status, 0);
  assert.match(look.stdout, /recordings: 2\n/);
  // In numbers only.
  assert.ok(![ann.id, "Ann", "mic-", "one"].some((secret) => look.stdout.includes(secret)));
  for (const wish of ["--delete", "--delete=3", "--delete=x"]) assert.equal(step(wish).status, 1, wish);
  assert.deepEqual(countRecordings(db, dataDir), before);

  assert.match(step("--delete=2").stdout, /^Deleted:/);
  const now = countRecordings(db, dataDir);
  assert.ok(Object.values(now).every((value) => value === 0), JSON.stringify(now));
  assert.deepEqual([others(), existsSync(join(dataDir, "sos"))], [rest, false]);
  assert.equal((await call(ann, "/v1/safety/outside")).topic, topic);
});

test("a new server has no place for them, and the step makes no database where there is none", async () => {
  const fresh = mkdtempSync(join(tmpdir(), "hugsper-recordings-")), base = openDatabase(fresh);
  assert.deepEqual(base.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'sos%' AND type = 'table'").all().map((row) => row.name), ["sos_outside"]);
  assert.equal(countRecordings(base, fresh).recordings, 0);
  const empty = mkdtempSync(join(tmpdir(), "hugsper-recordings-"));
  assert.throws(() => execFileSync(process.execPath, [script], { env: { ...process.env, DATA_DIR: empty }, stdio: "pipe" }));
  assert.ok(!existsSync(join(empty, "hugsper.sqlite")));
});
