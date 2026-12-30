import { copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { backUp, backupSettings, backupStatus, createBackups, filesIn } from "../src/backup.js";

const DAY = 24 * 60 * 60_000;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const temp = () => mkdtempSync(join(tmpdir(), "hugsper-backup-"));

async function serve(dataDir) {
  const { server, db } = createApp({ dataDir, reach: { key: "k" } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, path, body, type) => fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST", body: type ? body : body && JSON.stringify(body),
    headers: { "content-type": type || "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const close = () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); };
  return { db, call, close };
}

/** A data folder in a folder of its own, with a room that holds words and a picture. */
async function used() {
  const home = temp(), dataDir = join(home, "Data");
  const app = await serve(dataDir);
  const { session } = await (await app.call(null, "/v1/auth/dev", { displayName: "Ann" })).json();
  const token = session.accessToken;
  const { room } = await (await app.call(token, "/v1/rooms", {})).json();
  await app.call(token, `/v1/rooms/${room.id}/media`, { text: "remember this" });
  const { item } = await (await app.call(token, `/v1/rooms/${room.id}/media?text=x`, PNG, "image/png")).json();
  return { ...app, home, dataDir, token, room: room.id, picture: item.id };
}

test("a backup made while the server runs can be restored, and holds no key", async () => {
  const us = await used();
  const { path } = await backUp({ db: us.db, dataDir: us.dataDir });
  assert.equal(backupSettings(us.dataDir).folder, join(us.home, "Data Backups"));
  await us.close();
  assert.ok(!filesIn(path).some((file) => file.includes("data-key") || file.includes("server.log")));

  const restored = join(temp(), "Data");
  cpSync(path, restored, { recursive: true });
  copyFileSync(join(us.dataDir, "data-key"), join(restored, "data-key"));
  const again = await serve(restored);
  const { items } = await (await again.call(us.token, `/v1/rooms/${us.room}/media`)).json();
  assert.deepEqual(items.map((item) => item.text), ["x", "remember this"]);
  assert.deepEqual(Buffer.from(await (await again.call(us.token, `/v1/media/${us.picture}`)).arrayBuffer()), PNG);
  await again.close();
});

test("unchanged files are shared, and only the chosen number is kept", async () => {
  const us = await used(), folder = join(temp(), "elsewhere");
  writeFileSync(join(us.dataDir, "settings.json"), JSON.stringify({ backupFolder: folder, backups: 2 }));
  const paths = [];
  for (let day = 0; day < 3; day += 1) paths.push((await backUp({ db: us.db, dataDir: us.dataDir, now: Date.now() + day * DAY })).path);
  assert.equal(readdirSync(folder).length, 2);
  assert.ok(!existsSync(paths[0]));
  const inode = (path) => statSync(join(path, "media", us.picture)).ino;
  assert.equal(inode(paths[1]), inode(paths[2]));
  await us.close();
});

test("a backup that cannot be made says so, and leaves the disk and the older ones alone", async () => {
  const us = await used();
  let at = Date.now();
  const seen = [];
  const backups = (more) => createBackups({ db: us.db, dataDir: us.dataDir, now: () => at, onChange: (status) => seen.push(status), ...more });
  assert.equal((await backups().run()).error, null);
  assert.equal(backups().due(), false);
  at += DAY;
  assert.equal(backups().due(), true);
  const full = await backups({ free: () => 1_000 }).run();
  assert.match(full.error, /not enough free space/);
  assert.deepEqual([full.success, seen.at(-1).error, backupStatus(us.dataDir).error], [at - DAY, full.error, full.error]);
  assert.equal(readdirSync(join(us.home, "Data Backups")).length, 1);

  for (const [backupFolder, why] of [["/no/such/disk/Backups", /not there/], [join(us.dataDir, "inside"), /inside the data folder/], ["relative", /whole path/]]) {
    writeFileSync(join(us.dataDir, "settings.json"), JSON.stringify({ backupFolder }));
    assert.match((await backups().run()).error, why);
  }
  await us.close();
});
