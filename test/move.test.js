import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import { moveData } from "../desktop/move.js";
import { openDatabase } from "../src/db.js";

const PNG = "made-up picture";

/** A folder as the app before the rename leaves it, with made-up content and a database that was not closed. */
function oldFolder() {
  const root = mkdtempSync(join(tmpdir(), "hugsper-move-")), from = join(root, "Soulbeat Server"), to = join(root, "Hugsper Server");
  mkdirSync(from);
  const db = openDatabase(from);
  db.exec("INSERT INTO users (id, display_name, created_at) VALUES ('u', 'U', 1); INSERT INTO rooms (id, name, created_at) VALUES ('r', 'Us', 1)");
  db.prepare("INSERT INTO events (room_id, actor_id, type, payload, created_at) VALUES ('r', 'u', 'message', ?, 1)").run(db.seal('{"text":"made up"}'));
  db.prepare("INSERT INTO voice_clips (id, room_id, author_id, path, duration_ms, created_at) VALUES ('v', 'r', 'u', ?, 100, 1)").run(join(from, "voice", "v"));
  mkdirSync(join(from, "voice"));
  mkdirSync(join(from, "media"));
  mkdirSync(join(from, "desktop", "Cache"), { recursive: true });
  db.vault.writeFile(join(from, "voice", "v"), Buffer.from("made-up sound"));
  db.vault.writeFile(join(from, "media", "m"), Buffer.from(PNG));
  db.close();
  // As after a crash: the last words are only in the side file.
  const open = new DatabaseSync(join(from, "hugsper.sqlite"));
  open.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  open.prepare("INSERT INTO users (id, display_name, created_at) VALUES ('late', 'L', 2)").run();
  for (const part of ["", "-wal", "-shm"]) copyFileSync(join(from, `hugsper.sqlite${part}`), join(root, `keep${part}`));
  open.close();
  for (const part of ["", "-wal", "-shm"]) copyFileSync(join(root, `keep${part}`), join(from, `soulbeat.sqlite${part}`));
  for (const part of ["hugsper.sqlite"]) rmSync(join(from, part));
  writeFileSync(join(from, "server-key"), "made-up-key", { mode: 0o600 });
  writeFileSync(join(from, "settings.json"), JSON.stringify({ tunnelUrl: "https://home.example.org", tunnelToken: "made-up", appleTeam: "TEAM123456" }));
  writeFileSync(join(from, "AuthKey_ABCDEFGHIJ.p8"), "made-up", { mode: 0o600 });
  writeFileSync(join(from, "desktop", "choices.json"), '{"keepsAwake":false}');
  writeFileSync(join(from, "desktop", "Cache", "junk"), "junk");
  return { root, from, to };
}

/** Every file with its content and time, to see that nothing changed. */
const picture = (folder) => readdirSync(folder, { recursive: true }).sort().map((name) => {
  const info = statSync(join(folder, name));
  return info.isFile() ? [name, info.mtimeMs, readFileSync(join(folder, name), "base64")] : [name];
});

test("the data is copied and checked, and the old folder stays as it was", () => {
  const { from, to } = oldFolder();
  const before = picture(from);
  assert.equal(moveData(from, to), "moved");
  assert.deepEqual(picture(from), before);
  for (const name of ["data-key", "server-key", "settings.json", "AuthKey_ABCDEFGHIJ.p8", "voice/v", "media/m", "desktop/choices.json"]) {
    assert.deepEqual(readFileSync(join(to, name)), readFileSync(join(from, name)), name);
  }
  assert.ok(!existsSync(join(to, "desktop", "Cache")));
  if (process.platform !== "win32") assert.equal(statSync(join(to, "server-key")).mode & 0o777, 0o600);
  const db = openDatabase(to);
  assert.ok(existsSync(join(to, "hugsper.sqlite")) && !existsSync(join(to, "soulbeat.sqlite")));
  assert.equal(db.prepare("SELECT count(*) AS n FROM users").get().n, 2);
  assert.equal(JSON.parse(db.prepare("SELECT payload FROM events").get().payload).text, "made up");
  // The voice message is looked for in the new place.
  assert.equal(db.prepare("SELECT path FROM voice_clips").get().path, join(to, "voice", "v"));
  assert.equal(db.vault.readFile(join(to, "voice", "v")).toString(), "made-up sound");
  db.close();
  // The second start changes nothing, also when the old folder has changed since.
  writeFileSync(join(from, "server-key"), "another");
  assert.equal(moveData(from, to), "already");
  assert.equal(readFileSync(join(to, "server-key"), "utf8"), "made-up-key");
});

test("without old data there is nothing to move", () => {
  const root = mkdtempSync(join(tmpdir(), "hugsper-move-"));
  assert.equal(moveData(join(root, "none"), join(root, "new")), "none");
  mkdirSync(join(root, "empty", "desktop"), { recursive: true });
  assert.equal(moveData(join(root, "empty"), join(root, "new")), "none");
  assert.ok(!existsSync(join(root, "new")));
});

test("what the new folder held without data is put aside, and folders are never mixed", () => {
  const { root, from, to } = oldFolder();
  mkdirSync(join(to, "desktop"), { recursive: true });
  writeFileSync(join(to, "desktop", "own"), "1");
  assert.equal(moveData(from, to), "moved");
  assert.equal(readdirSync(root).filter((name) => name.startsWith("Hugsper Server.before-move-")).length, 1);
  const other = oldFolder();
  mkdirSync(other.to);
  writeFileSync(join(other.to, "settings.json"), "{}");
  assert.throws(() => moveData(other.from, other.to), /not mixed/);
  assert.deepEqual(readdirSync(other.to), ["settings.json"]);
});

test("a copy that fails or differs leaves no new folder behind", () => {
  const { root, from, to } = oldFolder();
  const before = picture(from);
  const full = () => { throw new Error("no space left"); };
  const wrong = (a, b) => (a.endsWith("m") ? writeFileSync(b, "other") : copyFileSync(a, b));
  const written = (a, b) => { copyFileSync(a, b); if (a.endsWith("settings.json")) writeFileSync(join(from, "server.log"), "a server is writing"); };
  assert.throws(() => moveData(from, to, { copy: full }), /no space left/);
  assert.throws(() => moveData(from, to, { copy: wrong }), /not the same/);
  assert.deepEqual(picture(from), before);
  assert.throws(() => moveData(from, to, { copy: written }), /changed while/);
  assert.deepEqual(readdirSync(root).filter((name) => name.startsWith("Hugsper")), []);
});

test("data that cannot be opened stops the start", () => {
  const damaged = oldFolder();
  writeFileSync(join(damaged.from, "data-key"), `${Buffer.alloc(32, 7).toString("base64url")}\n`);
  assert.throws(() => moveData(damaged.from, damaged.to), /does not open/);
  const keyless = oldFolder();
  rmSync(join(keyless.from, "data-key"));
  assert.throws(() => moveData(keyless.from, keyless.to), /data-key is missing/);
  assert.ok(!existsSync(damaged.to) && !existsSync(keyless.to));
});

test("an old folder that cannot be read stops the start", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const { from, to } = oldFolder();
  chmodSync(from, 0o000);
  try { assert.throws(() => moveData(from, to), /EACCES|EPERM/); } finally { chmodSync(from, 0o700); }
  chmodSync(join(from, "data-key"), 0o000);
  try { assert.throws(() => moveData(from, to), /could not be copied/); } finally { chmodSync(join(from, "data-key"), 0o600); }
  assert.ok(!existsSync(to));
});

test("nothing is copied while the old app still runs", { skip: process.platform === "win32" }, () => {
  const { from, to } = oldFolder();
  symlinkSync(`made-up-host-${process.pid}`, join(from, "desktop", "SingletonLock"));
  assert.throws(() => moveData(from, to), /still running/);
  assert.ok(!existsSync(to));
});
