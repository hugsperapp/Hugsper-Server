import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { openDatabase } from "../src/db.js";

/** Earlier apps know one question for every recording. Newer ones ask for voice and for video, and for the shared screen with it. */
let server, base, db;
async function call(who, method, path, body) {
  const response = await fetch(base + path, { method, body: body ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}) } });
  return { status: response.status, ...await response.json().catch(() => ({})) };
}
const person = async (name) => { const { user, session } = await call(null, "POST", "/v1/auth/dev", { displayName: name }); return { id: user.id, token: session.accessToken }; };
async function pair() {
  const [a, b] = [await person("A"), await person("B")], room = (await call(a, "POST", "/v1/rooms", {})).room.id;
  await call(b, "POST", "/v1/invites/accept", { code: (await call(a, "POST", `/v1/rooms/${room}/invites`, {})).invite.code });
  return [a, b, room];
}
// What the two kinds of app say.
const oldYes = (who, room, allowed = true) => call(who, "PUT", `/v1/rooms/${room}/recording`, { allowed, version: "old" });
const oldShow = (who, room, kind) => call(who, "POST", `/v1/rooms/${room}/recording`, { what: "show", id: "a-1", kind });
const answer = (who, room, kind, allowed = true, screen) => call(who, "PUT", `/v1/rooms/${room}/recording/approvals`, { kind, allowed, screen, version: "new" });
const show = (who, room, kind) => call(who, "POST", `/v1/rooms/${room}/recording`, { what: "show", id: "a-1", kind, approvals: true });
const oldView = async (who, room, of) => { const { answered, allowed } = (await call(who, "GET", `/v1/rooms/${room}/recording`)).people.find((one) => one.userId === of.id); return [answered, allowed]; };
const newView = async (who, room, of) => (await call(who, "GET", `/v1/rooms/${room}/recording/approvals`)).people.find((one) => one.userId === of.id);
// The newer answer counts, so the two need different times.
const later = () => new Promise((resolve) => setTimeout(resolve, 5));

before(async () => {
  ({ server, db } = createApp({ dataDir: mkdtempSync(join(tmpdir(), "hugsper-approvals-")) }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections?.(); server.close(); });

test("each kind needs the yes of both, and is off until then", async () => {
  const [a, b, room] = await pair();
  assert.deepEqual((await newView(a, room, a)), { userId: a.id, voice: { answered: false, allowed: false }, video: { answered: false, allowed: false } });
  await answer(a, room, "voice");
  assert.equal((await show(a, room, "voice")).status, 409);
  await answer(b, room, "voice");
  assert.deepEqual([(await show(a, room, "voice")).status, (await show(b, room, "voice")).status, (await show(a, room, "video")).status], [202, 202, 409]);
  await answer(a, room, "video"); await answer(b, room, "video");
  assert.equal((await show(a, room, "video")).status, 202);
  // Taking one back leaves the other.
  await answer(b, room, "video", false);
  assert.deepEqual([(await show(a, room, "video")).status, (await show(a, room, "voice")).status], [409, 202]);
});

test("the shared screen is part of the yes to video, and can be taken back alone", async () => {
  const [a, b, room] = await pair();
  await answer(a, room, "video");
  assert.equal((await newView(b, room, a)).video.screen, false);
  await answer(a, room, "video", true, true);
  assert.deepEqual([(await newView(b, room, a)).video.screen, (await newView(b, room, a)).video.version], [true, "new"]);
  assert.equal((await answer(a, room, "screen", false)).status, 200);
  const { allowed, screen } = (await newView(b, room, a)).video;
  assert.deepEqual([allowed, screen], [true, false]);
  // A yes to it needs the question.
  assert.equal((await answer(a, room, "screen", true)).status, 400);
  await answer(a, room, "video", false, true);
  assert.equal((await newView(b, room, a)).video.screen, false);
  await answer(a, room, "voice", true, true);
  assert.equal((await newView(b, room, a)).voice.screen, undefined);
  for (const wrong of [{ kind: "all", allowed: true, version: "x" }, { kind: "video", allowed: "yes", version: "x" }, { kind: "video", allowed: true }, { kind: "video", allowed: true, version: "x", screen: "yes" }]) {
    assert.equal((await call(a, "PUT", `/v1/rooms/${room}/recording/approvals`, wrong)).status, 400);
  }
});

test("two earlier apps notice nothing", async () => {
  const [a, b, room] = await pair();
  assert.equal((await oldShow(a, room, "video")).status, 409);
  await oldYes(a, room); await oldYes(b, room);
  assert.deepEqual([await oldView(a, room, a), await oldView(a, room, b)], [[true, true], [true, true]]);
  assert.deepEqual([(await oldShow(a, room, "voice")).status, (await oldShow(b, room, "video")).status], [202, 202]);
  await oldYes(b, room, false);
  assert.deepEqual([await oldView(a, room, b), (await oldShow(a, room, "voice")).status], [[true, false], 409]);
});

test("a yes to the earlier question never becomes a new one", async () => {
  const [a, b, room] = await pair();
  await oldYes(a, room); await oldYes(b, room);
  const seen = await newView(a, room, b);
  assert.deepEqual([seen.voice.earlier, seen.video.earlier, seen.video.screen], [true, true, undefined]);
  // Not for the person who records with a new app.
  assert.deepEqual([(await show(a, room, "voice")).status, (await show(a, room, "video")).status], [409, 409]);
  // The other person still has the earlier app, so its yes counts as before.
  await answer(a, room, "video", true, true);
  assert.equal((await show(a, room, "video")).status, 202);
  // Their new app sets it aside and asks again.
  assert.equal((await call(b, "DELETE", `/v1/rooms/${room}/recording/approvals`)).status, 200);
  assert.deepEqual([(await newView(a, room, b)).video, await oldView(a, room, b)], [{ answered: false, allowed: false }, [false, false]]);
  assert.equal((await show(a, room, "video")).status, 409);
  // The answer from then is kept.
  assert.equal(db.prepare("SELECT allowed FROM recording_consents WHERE room_id = ? AND user_id = ?").get(room, b.id).allowed, 1);
  // An earlier app of the same person says yes again: still nothing about video or the screen, once there is a new answer.
  await later(); await answer(b, room, "voice"); await later(); await oldYes(b, room);
  const now = await newView(a, room, b);
  assert.deepEqual([now.voice.allowed, now.voice.earlier, now.video], [true, undefined, { answered: false, allowed: false }]);
  await answer(b, room, "video"); await later(); await oldYes(b, room);
  assert.equal((await newView(a, room, b)).video.screen, false);
  assert.equal((await show(a, room, "video")).status, 202);
});

test("a no counts for everything, whichever app says it", async () => {
  const [a, b, room] = await pair();
  await oldYes(b, room, false);
  assert.deepEqual([(await newView(a, room, b)).voice.answered, (await newView(a, room, b)).voice.allowed], [true, false]);
  // Setting aside is for a yes.
  await call(b, "DELETE", `/v1/rooms/${room}/recording/approvals`);
  assert.equal((await newView(a, room, b)).video.answered, true);
  for (const kind of ["voice", "video"]) { await answer(a, room, kind, true, kind === "video" || undefined); await answer(b, room, kind, true, kind === "video" || undefined); }
  assert.equal((await show(a, room, "video")).status, 202);
  await later(); await oldYes(b, room, false);
  const { voice, video } = await newView(a, room, b);
  assert.deepEqual([voice.allowed, video.allowed, video.screen], [false, false, false]);
  assert.deepEqual([(await show(a, room, "voice")).status, (await oldShow(a, room, "voice")).status], [409, 409]);
});

test("an earlier app may record someone with a new one only after both new yeses", async () => {
  const [a, b, room] = await pair();
  await oldYes(a, room);
  await answer(b, room, "voice");
  assert.deepEqual([await oldView(a, room, b), (await oldShow(a, room, "voice")).status], [[false, false], 409]);
  await answer(b, room, "video");
  assert.deepEqual([await oldView(a, room, b), (await oldShow(a, room, "voice")).status, (await oldShow(a, room, "video")).status], [[true, true], 202, 202]);
  await later(); await answer(b, room, "video", false);
  assert.deepEqual([await oldView(a, room, b), (await oldShow(a, room, "video")).status], [[true, false], 409]);
});

test("the words say which kind of app they come from, and an answer is told to the others", async () => {
  const [a, b, room] = await pair(), poll = () => call(b, "GET", `/v1/rooms/${room}/poll?after=1000000000&device=phone`);
  const next = async (say) => { const waiting = poll(); await new Promise((resolve) => setTimeout(resolve, 60)); await say(); return (await waiting).events[0].payload; };
  const word = (approvals) => () => call(a, "POST", `/v1/rooms/${room}/recording`, { what: "ask", id: "ask", kind: "video", approvals });
  assert.deepEqual(await next(word(true)), { what: "ask", id: "ask", kind: "video", approvals: true });
  assert.deepEqual(await next(word(undefined)), { what: "ask", id: "ask", kind: "video" });
  assert.deepEqual(await next(() => answer(a, room, "screen", false)), { what: "consent", id: "consent", kind: "video" });
});

test("leaving the room ends it, and the export has it", async () => {
  const [a, b, room] = await pair();
  await answer(b, room, "video", true, true);
  const [mine] = (await call(b, "GET", "/v1/me/export")).recordingApprovals;
  assert.deepEqual([mine.kind, mine.allowed, mine.screen, mine.version], ["video", 1, 1, "new"]);
  await call(b, "POST", `/v1/rooms/${room}/leave`, {});
  assert.equal(db.prepare("SELECT count(*) AS n FROM recording_approvals WHERE room_id = ? AND user_id = ?").get(room, b.id).n, 0);
  assert.equal((await call(a, "GET", `/v1/rooms/${room}/recording/approvals`)).people.length, 1);
});

test("a database from before keeps its answers", () => {
  const dir = mkdtempSync(join(tmpdir(), "hugsper-approvals-")), old = openDatabase(dir);
  old.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE recording_approvals;
    ALTER TABLE recording_consents DROP COLUMN replaced_at;
    INSERT INTO recording_consents (room_id, user_id, allowed, version, updated_at) VALUES ('r', 'u', 1, 'old', 5);
  `);
  old.close();
  const next = openDatabase(dir);
  assert.deepEqual({ ...next.prepare("SELECT * FROM recording_consents").get() }, { room_id: "r", user_id: "u", allowed: 1, version: "old", updated_at: 5, replaced_at: null });
  assert.equal(next.prepare("SELECT count(*) AS n FROM recording_approvals").get().n, 0);
});
