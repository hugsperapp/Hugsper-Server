import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";

/** News that must not get lost, and who gets in from outside. */
let server, db, base;

async function call(who, path, body, { method = body ? "POST" : "GET", headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, { method, body: body && JSON.stringify(body), headers: { ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...headers } });
  return { status: response.status, ...await response.json().catch(() => ({})) };
}
async function person(displayName) {
  const { user, session } = await call(null, "/v1/auth/dev", { displayName });
  return { id: user.id, token: session.accessToken };
}
async function pair(a, b) {
  const room = (await call(a, "/v1/rooms", {})).room.id;
  await call(b, "/v1/invites/accept", { code: (await call(a, `/v1/rooms/${room}/invites`, {})).invite.code });
  return room;
}

before(async () => {
  ({ server, db } = createApp({ dataDir: mkdtempSync(join(tmpdir(), "hugsper-review-")), reach: { key: "k", openToApple: true } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });

test("news that someone may not see does not hide what comes after it, however much it is", async () => {
  const [a, b] = [await person("Ann"), await person("Ben")];
  const room = await pair(a, b);
  const add = db.prepare("INSERT INTO events (room_id, actor_id, type, payload, created_at) VALUES (?, ?, 'care.alert', ?, ?)");
  const last = () => Number(db.prepare("SELECT max(revision) AS last FROM events").get().last);
  const start = last();
  for (let time = 0; time < 450; time += 1) add.run(room, a.id, db.seal(JSON.stringify({ to: a.id })), Date.now());
  await call(a, `/v1/rooms/${room}/reactions`, { kind: "kiss" });
  for (const way of ["events", "poll"]) assert.deepEqual((await call(b, `/v1/rooms/${room}/${way}?after=${start}`)).events.map((event) => event.type), ["reaction"], way);

  // An open stream brings everything that was missed before it goes on with what is new.
  for (let time = 0; time < 250; time += 1) add.run(room, a.id, db.seal("{}"), Date.now());
  const link = new AbortController(), expected = last() - start - 450;
  const response = await fetch(`${base}/v1/rooms/${room}/stream?after=${start}`, { headers: { authorization: `Bearer ${b.token}` }, signal: link.signal });
  let text = "";
  for await (const part of response.body) { text += Buffer.from(part); if (text.split("data: ").length > 200) break; }
  link.abort();
  assert.equal(text.split("data: ").length - 1, expected);
});

test("with an open server, an account with only a name still needs the key from outside", async () => {
  const guest = { "cf-connecting-ip": "203.0.113.9" }, eve = await person("Eve");
  const visit = async (headers) => { const { status, error } = await call(eve, "/v1/rooms", undefined, { headers }); return error?.code ?? status; };
  assert.deepEqual([await visit(guest), await visit({ ...guest, "x-soulbeat-key": "k" }), await visit({})], ["server_key_required", 200, 200]);
  db.prepare("UPDATE users SET apple_sub = 'apple-eve' WHERE id = ?").run(eve.id);
  assert.equal(await visit(guest), 200);
});
