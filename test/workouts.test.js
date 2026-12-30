import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { runRetention } from "../src/retention.js";
import { workouts as rules } from "../src/workouts.js";

const MINUTE = 60_000;
let server, base, db, apple;
const pushes = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(who, path, body, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(`${base}${path}`, { method, body: body && JSON.stringify(body), headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}) } });
  return { status: response.status, ...await response.json() };
}
async function person(name) {
  const { user, session } = await call(null, "/v1/auth/dev", { displayName: name });
  return { id: user.id, token: session.accessToken };
}
const allow = async (from, to, metric, granted = true) => assert.equal((await call(from, "/v1/health/consent", { partnerId: to.id, metric, granted })).status, 200);

/** Mia exercises, and Ali has a phone with the app. Mia turned everything on an hour ago. */
async function couple({ on = true } = {}) {
  const [mia, ali] = [await person("Mia"), await person("Ali")];
  const room = (await call(mia, "/v1/rooms", {})).room.id;
  const { code } = (await call(mia, `/v1/rooms/${room}/invites`, {})).invite;
  assert.equal((await call(ali, "/v1/invites/accept", { code })).status, 200);
  const token = randomUUID().replaceAll("-", "");
  await call(ali, "/v1/devices", { token, platform: "ios" });
  if (on) {
    for (const metric of ["active", "workouts"]) await allow(mia, ali, metric);
    db.prepare("UPDATE health_consents SET updated_at = ? WHERE owner_id = ?").run(Date.now() - 12 * 60 * MINUTE, mia.id);
  }
  return {
    mia, ali, room, token,
    tell: (list, deleted = []) => call(mia, "/v1/workouts", { workouts: [list].flat(), deleted }),
    heard: async () => (await call(ali, `/v1/rooms/${room}/events?after=0`)).events.filter((event) => event.type.startsWith("workout.")),
    pushed: async () => { await wait(80); return pushes.filter((push) => push.token === token && push.aps?.alert); },
  };
}
/** Ended `ago` minutes before now. */
const swim = (more = {}, ago = 1, minutes = 32) => ({ id: randomUUID().toUpperCase(), kind: "swim", start: Date.now() - (ago + minutes) * MINUTE, end: Date.now() - ago * MINUTE, minutes, meters: 1000, ...more });

before(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hugsper-workouts-"));
  apple = http2.createServer((req, res) => {
    let text = "";
    req.on("data", (part) => { text += part; });
    req.on("end", () => { pushes.push({ token: req.url.split("/").pop(), text, ...JSON.parse(text) }); res.end(); });
  });
  await new Promise((resolve) => apple.listen(0, "127.0.0.1", resolve));
  const keyPath = join(dataDir, "test.p8");
  writeFileSync(keyPath, generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }));
  Object.assign(process.env, { APNS_KEY_ID: "KEY", APNS_TEAM_ID: "TEAM", APNS_KEY_PATH: keyPath, APNS_URL: `http://127.0.0.1:${apple.address().port}` });
  ({ server, db } = createApp({ dataDir }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  apple.close();
});

test("a finished workout is told once, and Apple learns only the name and that it was a workout", async () => {
  const { mia, room, tell, heard, pushed } = await couple();
  const one = swim();
  await tell(one);
  // The watch reports it too, and later once more.
  await Promise.all([tell(one), tell({ ...one, id: one.id.toLowerCase() })]);
  const [event, ...more] = await heard();
  assert.deepEqual(more, []);
  assert.deepEqual([event.payload.kind, event.payload.minutes, event.payload.meters], ["swim", 32, 1000]);
  const [push, ...others] = await pushed();
  assert.deepEqual(others, []);
  assert.deepEqual([push.aps.alert.body, push.aps.category, push.revision, push.type], ["Mia finished a workout.", "workout", event.revision, "workout.done"]);
  assert.equal(push.aps["interruption-level"], undefined);
  assert.ok(!/swim|1000|32/.test(push.text.replaceAll(room, "").replace(String(event.revision), "")));
  // It is not part of the conversation, and not a thing the sender hears of.
  assert.ok(!(await call(mia, `/v1/rooms/${room}/thread`)).items.some((item) => item.event));
  assert.ok(!(await call(mia, `/v1/rooms/${room}/events?after=0`)).events.some((item) => item.type === "workout.done"));
});

test("without a distance there is none, and an unknown kind is a workout", async () => {
  const { tell, heard } = await couple();
  await tell(swim({ kind: "<b>", meters: 0 }));
  const [{ payload }] = await heard();
  assert.equal(payload.kind, "other");
  assert.ok(!("meters" in payload));
});

test("old, short, and broken ones are not told, nor any from before the switch", async () => {
  const { mia, tell, heard } = await couple();
  await tell([swim({}, rules.newsMs / MINUTE + 5), swim({}, 1, 4), swim({ id: "x" }), swim({ end: "now" }), swim({}, -60), null, 7]);
  assert.deepEqual(await heard(), []);
  db.prepare("UPDATE health_consents SET updated_at = ? WHERE owner_id = ?").run(Date.now() - 10 * MINUTE, mia.id);
  await tell(swim({}, 15));
  assert.deepEqual(await heard(), []);
  await tell(swim({}, 5));
  assert.equal((await heard()).length, 1);
});

test("it needs both switches, and turning one off takes back what was told", async () => {
  const { mia, ali, tell, heard } = await couple({ on: false });
  await tell(swim());
  await allow(mia, ali, "workouts");
  await tell(swim({}, 0));
  assert.deepEqual(await heard(), []);
  await allow(mia, ali, "active");
  db.prepare("UPDATE health_consents SET updated_at = 0 WHERE owner_id = ?").run(mia.id);
  assert.equal((await call(ali, `/v1/workouts?partnerId=${mia.id}`)).tells, true);
  await tell(swim());
  assert.equal((await heard()).length, 1);
  await allow(mia, ali, "active", false);
  assert.deepEqual(await heard(), []);
  await allow(mia, ali, "active");
  assert.equal((await call(ali, `/v1/workouts?partnerId=${mia.id}`)).tells, false);
});

test("an edited workout, or a second app with the same one, is not told again, and a deleted one is taken back", async () => {
  const { room, ali, tell, heard, pushed } = await couple();
  const first = swim(), edited = swim({ meters: 1100 }), next = swim({ kind: "run" }, 0, 0);
  await tell(first);
  await tell(edited, [first.id]);
  assert.deepEqual((await heard()).map((event) => event.type), ["workout.done"]);
  const { revision } = (await heard())[0];
  await tell([], [edited.id]);
  const [gone, ...rest] = await heard();
  assert.deepEqual([gone.type, gone.payload.revision, gone.payload.removed, rest.length], ["workout.removed", revision, true, 0]);
  await tell([first, edited, next]);
  assert.equal((await heard()).length, 1);
  assert.equal((await pushed()).length, 1);
  // Nobody can take back what is not theirs.
  assert.equal((await call(ali, "/v1/workouts", { deleted: [first.id] })).status, 200);
  assert.ok(room);
});

test("the other person can turn these notices off, and quiet times count", async () => {
  const { mia, ali, token, tell, heard, pushed } = await couple();
  await call(ali, "/v1/workouts", { partnerId: mia.id, muted: true }, "PUT");
  const missed = swim({}, 60);
  await tell(missed);
  assert.deepEqual(await heard(), []);
  await call(ali, "/v1/workouts", { partnerId: mia.id, muted: false }, "PUT");
  await tell(missed);
  assert.deepEqual(await heard(), []);
  await call(ali, "/v1/devices", { token, platform: "ios", quiet: { from: 0, until: 0, zone: "UTC" } });
  await tell(swim());
  assert.equal((await heard()).length, 1);
  assert.deepEqual(await pushed(), []);
});

test("nobody hears of someone who appears offline or is blocked", async () => {
  const { mia, ali, tell, heard } = await couple();
  await call(mia, "/v1/me", { availability: "hidden" }, "PATCH");
  await tell(swim({}, 60));
  await call(mia, "/v1/me", { availability: "available" }, "PATCH");
  await call(mia, "/v1/blocks", { userId: ali.id });
  await tell(swim());
  await call(mia, `/v1/blocks/${ali.id}`, undefined, "DELETE");
  assert.deepEqual(await heard(), []);
});

test("an answer is a normal message that names the workout, only for the one who was told", async () => {
  const { mia, ali, room, tell, heard } = await couple();
  await tell(swim());
  const [{ revision }] = await heard();
  const answer = await call(ali, `/v1/rooms/${room}/messages`, { text: "Nice job!", about: revision });
  assert.deepEqual([answer.status, answer.event.payload.text, answer.event.payload.about], [201, "Nice job!", "swim"]);
  assert.equal((await call(mia, `/v1/rooms/${room}/thread`)).items.filter((item) => item.event?.payload.about === "swim").length, 1);
  // Sent again, because the first answer was lost.
  assert.equal((await call(ali, `/v1/rooms/${room}/messages`, { text: "Nice job!", about: revision })).event.revision, answer.event.revision);
  assert.equal((await call(mia, `/v1/rooms/${room}/thread`)).items.filter((item) => item.event).length, 1);
  // Not about one's own, not about anything else, and not from another room.
  assert.equal((await call(mia, `/v1/rooms/${room}/messages`, { text: "Me", about: revision })).event.payload.about, undefined);
  assert.equal((await call(ali, `/v1/rooms/${room}/messages`, { text: "Hi", about: answer.event.revision })).event.payload.about, undefined);
  const other = await couple();
  assert.equal((await call(other.ali, `/v1/rooms/${other.room}/messages`, { text: "Hi", about: revision })).event.payload.about, undefined);
});

test("after a day nothing of it is kept, and after parting nothing at all", async () => {
  const { mia, ali, room, tell } = await couple();
  const count = () => [db.prepare("SELECT count(*) AS n FROM events WHERE type LIKE 'workout.%' AND room_id = ?").get(room).n, db.prepare("SELECT count(*) AS n FROM workout_notices WHERE owner_id = ?").get(mia.id).n];
  await tell(swim());
  runRetention(db, mkdtempSync(join(tmpdir(), "hugsper-none-")), Date.now() + 23 * 60 * MINUTE);
  assert.deepEqual(count(), [1, 1]);
  runRetention(db, mkdtempSync(join(tmpdir(), "hugsper-none-")), Date.now() + 25 * 60 * MINUTE);
  assert.deepEqual(count(), [0, 0]);
  await tell(swim());
  await call(ali, `/v1/rooms/${room}/leave`, {});
  assert.deepEqual(count(), [0, 0]);
});
