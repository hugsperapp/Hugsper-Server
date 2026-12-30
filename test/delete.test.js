import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";

/** Either of the two people can delete anything in the conversation, for both, whoever sent it. */
let server, base, db, dataDir, apple;
const pushes = [];
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const M4A = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A "), Buffer.alloc(200, 5)]);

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
  return { a, b, room, at: `/v1/rooms/${room}` };
}
const files = (id) => readdirSync(dataDir, { recursive: true }).map(String).filter((name) => name.includes(id));
const events = async (who, at, after = 0) => (await call(who, `${at}/events?after=${after}`)).events;
const thread = async (who, at) => (await call(who, `${at}/thread`)).items;

const say = async (who, at) => (await call(who, `${at}/messages`, { text: "secret words" })).event.revision;
const words = async (who, at) => (await call(who, `${at}/media`, { text: "secret words" })).item.id;
const picture = async (who, at) => (await call(who, `${at}/media?text=x`, undefined, { method: "POST", raw: PNG, type: "image/png" })).item.id;
const spoken = async (who, at, kind) => (await call(who, `${at}/voice`, undefined, { method: "POST", raw: M4A, type: "audio/mp4", headers: { "x-duration-ms": "900", ...(kind ? { "x-kind": kind, "x-recording": randomUUID() } : {}) } })).voice.id;
const startFilm = async (who, at, sent) => (await call(who, `${at}/media/films`, { id: randomUUID(), width: 1, height: 1, durationMs: 1, sent })).id;
const part = (who, at, id, n = 0) => call(who, `${at}/media/films/${id}?part=${n}`, undefined, { method: "PUT", raw: Buffer.from("film") });
async function film(who, at, sent) {
  const id = await startFilm(who, at, sent);
  await part(who, at, id);
  assert.equal((await call(who, `${at}/media/films/${id}`, {})).status, 201);
  return id;
}

/** Every kind with files or a row of its own: how it is made, where it is deleted, and what says so. */
const KINDS = {
  words: [words, (id) => `/v1/media/${id}`, "media.changed", "mediaId"],
  picture: [picture, (id) => `/v1/media/${id}`, "media.changed", "mediaId"],
  "sent video": [(who, at) => film(who, at, true), (id) => `/v1/media/${id}`, "media.changed", "mediaId"],
  "recorded video call": [(who, at) => film(who, at), (id) => `/v1/media/${id}`, "media.changed", "mediaId"],
  "voice message": [spoken, (id) => `/v1/voice/${id}`, "voice.changed", "voiceId"],
  "recorded conversation": [(who, at) => spoken(who, at, "conversation"), (id) => `/v1/voice/${id}`, "voice.changed", "voiceId"],
};

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "hugsper-delete-"));
  apple = http2.createServer((req, res) => {
    let text = "";
    req.on("data", (data) => { text += data; });
    req.on("end", () => { pushes.push({ token: req.url.split("/").pop(), ...JSON.parse(text) }); res.end(); });
  });
  await new Promise((resolve) => apple.listen(0, "127.0.0.1", resolve));
  const keyPath = join(dataDir, "test.p8");
  writeFileSync(keyPath, generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }));
  Object.assign(process.env, { APNS_KEY_ID: "KEY", APNS_TEAM_ID: "TEAM", APNS_KEY_PATH: keyPath, APNS_URL: `http://127.0.0.1:${apple.address().port}` });
  ({ server, db } = createApp({ dataDir, reach: { key: "k" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  apple.close();
});

for (const [name, [make, path, type, key]] of Object.entries(KINDS)) {
  test(`${name}: the other person deletes it for both, and nobody else can`, async () => {
    const us = await pair(), others = await pair(), { a, b, at } = us;
    const id = await make(a, at);
    const before = (await events(b, at)).at(-1).revision;
    for (const stranger of [others.a, await person("Eve")]) assert.equal((await remove(stranger, path(id))).status, 403);
    assert.equal((await remove(b, path(id))).status, 200);
    assert.deepEqual([files(id), await thread(a, at)], [[], []]);
    // An app that was offline learns it from where it stopped.
    assert.ok((await events(a, at, before)).some((event) => event.type === type && event.payload[key] === id && event.payload.removed));
    assert.equal((await remove(a, path(id))).status, 404);
  });
}

test("both delete the same thing at once", async () => {
  const { a, b, at } = await pair();
  for (const [name, [make, path]] of Object.entries(KINDS)) {
    const id = await make(a, at);
    const answers = await Promise.all([remove(a, path(id)), remove(b, path(id))]);
    assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 404], name);
  }
  const revision = await say(a, at);
  const answers = await Promise.all([a, b].map((who) => remove(who, `${at}/messages/${revision}`)));
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 404]);
  assert.equal((await events(a, at)).filter((event) => event.type === "message.removed").length, 1);
});

test("a message is deleted by either, leaves no words behind, and only in its own room", async () => {
  const us = await pair(), others = await pair(), { a, b, room, at } = us;
  const revision = await say(a, at);
  await call(b, `${at}/receipts`, { upTo: revision, state: "seen" });
  assert.equal((await remove(others.a, `${at}/messages/${revision}`)).status, 403);
  // Under the own room, a number of another room finds nothing.
  assert.equal((await remove(others.a, `${others.at}/messages/${revision}`)).status, 404);
  // Only messages go this way.
  const picked = await picture(a, at);
  const added = (await events(a, at)).find((event) => event.type === "media.added").revision;
  assert.equal((await remove(b, `${at}/messages/${added}`)).status, 404);
  assert.equal(files(picked).length, 1);

  assert.equal((await remove(b, `${at}/messages/${revision}`)).status, 200);
  assert.ok(!JSON.stringify([await events(a, at), await thread(a, at), await call(a, `/v1/rooms/${room}/state`)]).includes("secret words"));
  assert.equal(db.prepare("SELECT count(*) AS count FROM receipts WHERE revision = ?").get(revision).count, 0);
  assert.deepEqual((await events(a, at, revision - 1)).filter((event) => event.type === "message.removed").map((event) => event.payload.revision), [revision]);
});

test("someone who is blocked cannot reach what the other sent", async () => {
  const { a, b, at } = await pair();
  const [revision, id, voice] = [await say(a, at), await picture(a, at), await spoken(a, at)];
  assert.equal((await call(b, "/v1/blocks", { userId: a.id })).status, 200);
  for (const path of [`${at}/messages/${revision}`, `/v1/media/${id}`, `/v1/voice/${voice}`]) assert.equal((await remove(b, path)).status, 404, path);
  assert.equal(files(id).length, 1);
});

test("the words stay with the person who wrote them, also for editing", async () => {
  const { a, b, at } = await pair();
  const id = await words(a, at);
  assert.equal((await call(b, `/v1/media/${id}`, { text: "mine now" }, { method: "PATCH" })).status, 403);
});

test("deleting while the writer's change is on its way brings nothing back", async () => {
  const { a, b, at } = await pair();
  const id = await words(a, at);
  let finish;
  const answer = new Promise((resolve) => {
    const request = http.request(`${base}/v1/media/${id}`, { method: "PATCH", headers: { authorization: `Bearer ${a.token}`, "content-type": "application/json" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.write('{"text":');
    finish = () => request.end('"changed"}');
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await remove(b, `/v1/media/${id}`)).status, 200);
  finish();
  assert.equal(await answer, 404);
  assert.deepEqual(await thread(a, at), []);
});

test("deleting a recording that is still being uploaded ends the upload", async () => {
  const { a, b, at } = await pair();
  for (const sent of [undefined, true]) {
    const id = await startFilm(a, at, sent);
    await part(a, at, id);
    assert.equal((await remove(b, `${at}/recording/${id}`)).status, 200);
    assert.equal((await part(a, at, id, 1)).status, 410);
    assert.equal((await call(a, `${at}/media/films/${id}`, {})).status, 410);
    assert.deepEqual(files(id), []);
  }
  // Sent again with the same name, it stays deleted.
  const talk = await spoken(a, at, "conversation");
  await remove(b, `/v1/voice/${talk}`);
  const again = await call(a, `${at}/voice`, undefined, { method: "POST", raw: M4A, type: "audio/mp4", headers: { "x-kind": "conversation", "x-recording": talk } });
  assert.equal(again.status, 410);
});

test("the recording way also deletes a video that the other one sent, and no picture", async () => {
  const { a, b, at } = await pair(), others = await pair();
  const [video, photo] = [await film(a, at, true), await picture(a, at)];
  await remove(others.a, `${others.at}/recording/${video}`);
  assert.equal(files(video).length, 1);
  for (const id of [video, photo]) await remove(b, `${at}/recording/${id}`);
  assert.deepEqual([files(video).length, files(photo).length], [0, 1]);
});

test("what is deleted while it plays, or before it arrived, is simply gone", async () => {
  const { a, b, at } = await pair();
  const [video, voice] = [await film(a, at, true), await spoken(a, at)];
  await remove(b, `/v1/media/${video}`);
  await remove(b, `/v1/voice/${voice}`);
  assert.equal((await call(b, `/v1/media/${video}`)).status, 404);
  assert.equal((await call(b, `/v1/voice/${voice}`)).status, 404);
});

test("sticky notes and drawings are deleted by either", async () => {
  const { a, b, at } = await pair(), others = await pair();
  const { note } = await call(a, `${at}/stickies`, { paper: "Sky" });
  await call(a, `${at}/canvas`, { type: "stroke.begin", noteId: note.id, strokeId: "s", points: [[0, 0]] });
  await call(a, `${at}/canvas`, { type: "stroke.begin", strokeId: "kept", points: [[0, 0]] });
  const { drawing } = await call(a, `${at}/drawings`, { title: "One" });
  for (const path of [`/v1/stickies/${note.id}`, `/v1/drawings/${drawing.id}`]) {
    assert.equal((await remove(others.a, path)).status, 403, path);
    assert.equal((await remove(b, path)).status, 200, path);
    assert.equal((await remove(a, path)).status, 404, path);
  }
  assert.ok(!JSON.stringify(await events(a, at)).includes('"s"'));
});

test("after a deletion the other one's app is woken, so that it can take the notification away", async () => {
  const { a, b, at } = await pair();
  const revision = await say(a, at);
  await call(b, "/v1/devices", { token: "b".repeat(64), platform: "ios" });
  await call(a, "/v1/devices", { token: "a".repeat(64), platform: "ios" });
  pushes.length = 0;
  await remove(a, `${at}/messages/${revision}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const woken = (token) => pushes.filter((push) => push.token === token && push.aps["content-available"]).length;
  assert.equal(woken("b".repeat(64)), 1);
  assert.ok(!pushes.some((push) => push.aps.alert), "Deleting is no news of its own");
});
