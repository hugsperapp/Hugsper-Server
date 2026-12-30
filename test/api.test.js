import { generateKeyPairSync } from "node:crypto";
import { readFileSync, chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { homeAddress, loadServerKey } from "../src/access.js";
import { keepReachable, openTunnel, ownTunnel } from "../src/tunnel.js";
import { reduceCanvas } from "../src/canvas.js";
import { openDatabase } from "../src/db.js";
import { createNearness } from "../src/nearness.js";
import { nextTime } from "../src/repeat.js";
import { config } from "../src/config.js";
import { runRetention } from "../src/retention.js";

// Some of these tests are about groups, which a later version may allow.
config.roomCap = 6;
let server;
let base;
let appleServer;
const pushes = [];

async function json(path, { method = "GET", token, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

before(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hugsper-"));
  // A stand-in for Apple's push server.
  appleServer = http2.createServer((req, res) => {
    let text = "";
    req.on("data", (part) => { text += part; });
    req.on("end", () => {
      pushes.push({ token: req.url.split("/").pop(), topic: req.headers["apns-topic"], kind: req.headers["apns-push-type"], collapse: req.headers["apns-collapse-id"], auth: req.headers.authorization, ...JSON.parse(text) });
      res.end();
    });
  });
  await new Promise((resolve) => appleServer.listen(0, "127.0.0.1", resolve));
  const keyPath = join(dataDir, "test.p8");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  Object.assign(process.env, {
    APNS_KEY_ID: "KEY", APNS_TEAM_ID: "TEAM", APNS_KEY_PATH: keyPath,
    APNS_URL: `http://127.0.0.1:${appleServer.address().port}`,
  });
  ({ server } = createApp({ dataDir, reach: { key: "test-key", home: () => "http://10.0.0.2:8787", away: "https://x.trycloudflare.com" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  appleServer.close();
});

test("health check", async () => {
  const { status, payload } = await json("/health");
  assert.equal(status, 200);
  assert.equal(payload.ok, true);
});

test("pair two users and exchange a reaction", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  assert.equal(alice.status, 201);
  assert.equal(bob.status, 201);

  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  assert.equal(created.status, 201);
  const roomId = created.payload.room.id;

  const invite = await json(`/v1/rooms/${roomId}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  assert.equal(invite.status, 201);

  const accepted = await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.payload.room.members.length, 2);

  const reaction = await json(`/v1/rooms/${roomId}/reactions`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { kind: "heart" },
  });
  assert.equal(reaction.status, 201);

  const events = await json(`/v1/rooms/${roomId}/events?after=0`, {
    token: bob.payload.session.accessToken,
  });
  assert.equal(events.status, 200);
  assert.equal(events.payload.events.some((event) => event.type === "reaction" && event.payload.kind === "heart"), true);
});

test("rejects reaction from a non-member", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const eve = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Eve" } });
  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Private" },
  });
  const reaction = await json(`/v1/rooms/${created.payload.room.id}/reactions`, {
    method: "POST",
    token: eve.payload.session.accessToken,
    body: { kind: "heart" },
  });
  assert.equal(reaction.status, 403);
});

test("unauthenticated spike echo is reachable", async () => {
  const get = await json("/v1/spike/echo");
  assert.equal(get.status, 200);
  assert.equal(get.payload.path, "https-get");
  const post = await json("/v1/spike/echo", { method: "POST", body: { source: "test" } });
  assert.equal(post.status, 200);
  assert.equal(post.payload.path, "https-post");
  assert.equal(post.payload.body.source, "test");
});

test("poll returns an existing reaction without waiting", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const roomId = created.payload.room.id;
  const invite = await json(`/v1/rooms/${roomId}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });
  await json(`/v1/rooms/${roomId}/reactions`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { kind: "smile" },
  });
  const polled = await json(`/v1/rooms/${roomId}/poll?after=0`, {
    token: bob.payload.session.accessToken,
  });
  assert.equal(polled.status, 200);
  assert.equal(polled.payload.events.some((event) => event.payload.kind === "smile"), true);
});

test("sse stream delivers a reaction", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const roomId = created.payload.room.id;
  const invite = await json(`/v1/rooms/${roomId}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });

  const controller = new AbortController();
  const streamResponse = await fetch(`${base}/v1/rooms/${roomId}/stream?after=0`, {
    headers: { authorization: `Bearer ${bob.payload.session.accessToken}` },
    signal: controller.signal,
  });
  assert.equal(streamResponse.status, 200);
  const reader = streamResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const connectedDeadline = Date.now() + 1000;
  while (Date.now() < connectedDeadline && !buffer.includes(": connected")) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }
  assert.equal(buffer.includes(": connected"), true);
  await json(`/v1/rooms/${roomId}/reactions`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { kind: "kiss" },
  });

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !buffer.includes("\"kind\":\"kiss\"")) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }
  controller.abort();
  assert.equal(buffer.includes("\"kind\":\"kiss\""), true);
});

test("canvas, haptic, reminder, and a third member", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const cara = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Cara" } });
  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const roomId = created.payload.room.id;
  const invite = await json(`/v1/rooms/${roomId}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });
  const second = await json(`/v1/rooms/${roomId}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  const joined = await json("/v1/invites/accept", {
    method: "POST",
    token: cara.payload.session.accessToken,
    body: { code: second.payload.invite.code },
  });
  assert.equal(joined.status, 200);
  assert.equal(joined.payload.room.members.length, 3);

  const stroke = await json(`/v1/rooms/${roomId}/canvas`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { type: "stroke.begin", strokeId: "s1", color: "#ffffff", width: 0.02, points: [[0.1, 0.2]] },
  });
  assert.equal(stroke.status, 201);
  const canvas = await json(`/v1/rooms/${roomId}/canvas`, { token: bob.payload.session.accessToken });
  assert.equal(canvas.payload.canvas.strokes.length, 1);

  const haptic = await json(`/v1/rooms/${roomId}/haptics`, {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { phrase: "love" },
  });
  assert.equal(haptic.status, 201);

  const reminder = await json(`/v1/rooms/${roomId}/reminders`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { title: "Call tonight", dueAt: Date.now() + 60_000 },
  });
  assert.equal(reminder.status, 201);
  const done = await json(`/v1/reminders/${reminder.payload.reminder.id}/complete`, {
    method: "POST",
    token: bob.payload.session.accessToken,
  });
  assert.equal(done.payload.reminder.status, "done");
});

test("health summary requires per-metric consent", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const invite = await json(`/v1/rooms/${created.payload.room.id}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });

  const denied = await json("/v1/health/summary", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { partnerId: bob.payload.user.id, day: "2026-12-24", steps: 1200, heartRate: { avg: 70 } },
  });
  assert.equal(denied.status, 403);

  await json("/v1/health/consent", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { partnerId: bob.payload.user.id, metric: "steps", granted: true },
  });
  const stored = await json("/v1/health/summary", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { partnerId: bob.payload.user.id, day: "2026-12-24", steps: 1200, heartRate: { avg: 70 } },
  });
  assert.equal(stored.status, 200);
  assert.equal(stored.payload.summary.steps, 1200);
  assert.equal(stored.payload.summary.heartRate, undefined);

  const fetched = await json(`/v1/health/summary?ownerId=${alice.payload.user.id}&day=2026-12-24`, {
    token: bob.payload.session.accessToken,
  });
  assert.equal(fetched.payload.summary.steps, 1200);
  assert.equal(fetched.payload.summary.heartRate, undefined);

  await json("/v1/health/consent", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { partnerId: bob.payload.user.id, metric: "steps", granted: false },
  });
  const hidden = await json(`/v1/health/summary?ownerId=${alice.payload.user.id}&day=2026-12-24`, {
    token: bob.payload.session.accessToken,
  });
  assert.equal(hidden.payload.summary, null);
});

test("apple sign-in rejects a missing identity token", async () => {
  const previous = process.env.ALLOW_UNVERIFIED_APPLE;
  delete process.env.ALLOW_UNVERIFIED_APPLE;
  const response = await json("/v1/auth/apple", {
    method: "POST",
    body: { appleSub: "abc", displayName: "Ada" },
  });
  if (previous) process.env.ALLOW_UNVERIFIED_APPLE = previous;
  assert.equal(response.status, 400);
  assert.equal(response.payload.error.code, "identity_token_required");
});

test("revoked invites cannot be accepted and canvas stays in its room", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const room = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const other = await json("/v1/rooms", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { name: "Other" },
  });
  const invite = await json(`/v1/rooms/${room.payload.room.id}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  const listed = await json(`/v1/rooms/${room.payload.room.id}/invites`, {
    token: alice.payload.session.accessToken,
  });
  assert.equal(listed.payload.invites.some((item) => item.code === invite.payload.invite.code), true);
  const revoked = await json(`/v1/invites/${invite.payload.invite.code}/revoke`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  assert.equal(revoked.status, 200);
  const accepted = await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });
  assert.equal(accepted.status, 404);

  await json(`/v1/rooms/${other.payload.room.id}/canvas`, {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { type: "stroke.begin", strokeId: "other", color: "#ffffff", width: 0.02, points: [[0.2, 0.2]] },
  });
  const canvas = await json(`/v1/rooms/${room.payload.room.id}/canvas`, {
    token: alice.payload.session.accessToken,
  });
  assert.equal(canvas.payload.canvas.strokes.length, 0);
});

test("invite codes ignore spaces inserted while typing", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const room = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const invite = await json(`/v1/rooms/${room.payload.room.id}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  const spaced = invite.payload.invite.code.split("").join(" ");
  const accepted = await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: spaced },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.payload.room.members.length, 2);
});

test("health consent works between room members and revoke hides one metric", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const cara = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Cara" } });
  const room = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const invite = await json(`/v1/rooms/${room.payload.room.id}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: cara.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });
  const consent = await json("/v1/health/consent", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { partnerId: bob.payload.user.id, metric: "steps", granted: true },
  });
  assert.equal(consent.status, 200);
  const stored = await json("/v1/health/summary", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { partnerId: bob.payload.user.id, day: "2026-12-24", steps: 1200, standMinutes: 8 },
  });
  assert.equal(stored.status, 200);
  assert.equal(stored.payload.summary.steps, 1200);
  assert.equal(stored.payload.summary.standMinutes, undefined);
  const seen = await json(`/v1/health/summary?ownerId=${alice.payload.user.id}&day=2026-12-24`, {
    token: bob.payload.session.accessToken,
  });
  assert.equal(seen.payload.summary.steps, 1200);
  await json("/v1/health/consent", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { partnerId: bob.payload.user.id, metric: "steps", granted: false },
  });
  const hidden = await json(`/v1/health/summary?ownerId=${alice.payload.user.id}&day=2026-12-24`, {
    token: bob.payload.session.accessToken,
  });
  assert.equal(hidden.payload.summary, null);
});

test("hidden availability looks offline to a partner", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const room = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const invite = await json(`/v1/rooms/${room.payload.room.id}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });
  await json("/v1/presence/heartbeat", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { roomId: room.payload.room.id, availability: "hidden", appState: "active" },
  });
  const seen = await json(`/v1/rooms/${room.payload.room.id}`, { token: bob.payload.session.accessToken });
  const aliceSeen = seen.payload.room.members.find((member) => member.id === alice.payload.user.id);
  assert.equal(aliceSeen.presence.state, "offline");
  assert.equal(aliceSeen.presence.availability, "hidden");
});

test("retention removes expired voice clips and old health summaries", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hugsper-retention-"));
  const { server: local, db } = createApp({ dataDir });
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve));
  const address = local.address();
  const localBase = `http://127.0.0.1:${address.port}`;
  const alice = await fetch(`${localBase}/v1/auth/dev`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Alice" }),
  }).then((response) => response.json());
  const bob = await fetch(`${localBase}/v1/auth/dev`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Bob" }),
  }).then((response) => response.json());
  db.prepare(`
    INSERT INTO rooms (id, name, created_at, revision) VALUES ('room-r', 'Us', 1, 0)
  `).run();
  db.prepare(`
    INSERT INTO memberships (room_id, user_id, role, joined_at) VALUES ('room-r', ?, 'member', 1)
  `).run(alice.user.id);
  db.prepare(`
    INSERT INTO voice_clips (id, room_id, author_id, duration_ms, path, created_at)
    VALUES ('old-voice', 'room-r', ?, 1000, ?, ?)
  `).run(alice.user.id, join(dataDir, "missing.m4a"), Date.now() - 8 * 24 * 60 * 60 * 1000);
  db.prepare(`
    INSERT INTO health_summaries (owner_id, partner_id, day, payload, updated_at)
    VALUES (?, ?, '2026-01-01', '{}', ?)
  `).run(alice.user.id, bob.user.id, Date.now() - 40 * 24 * 60 * 60 * 1000);
  const removed = runRetention(db, dataDir);
  assert.equal(removed.voice, 1);
  assert.equal(removed.health, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM voice_clips").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM health_summaries").get().n, 0);
  await new Promise((resolve) => local.close(resolve));
});

test("a block hides one person without freezing a group room", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const cara = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Cara" } });
  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const roomId = created.payload.room.id;
  const invite = await json(`/v1/rooms/${roomId}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });
  const second = await json(`/v1/rooms/${roomId}/invites`, { method: "POST", token: alice.payload.session.accessToken });
  await json("/v1/invites/accept", {
    method: "POST",
    token: cara.payload.session.accessToken,
    body: { code: second.payload.invite.code },
  });

  const blocked = await json("/v1/blocks", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { userId: bob.payload.user.id },
  });
  assert.equal(blocked.status, 200);

  const bobReaction = await json(`/v1/rooms/${roomId}/reactions`, {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { kind: "heart" },
  });
  assert.equal(bobReaction.status, 201);

  const aliceEvents = await json(`/v1/rooms/${roomId}/events?after=0`, {
    token: alice.payload.session.accessToken,
  });
  assert.equal(aliceEvents.payload.events.some((event) => event.actorId === bob.payload.user.id && event.type === "reaction"), false);

  const caraEvents = await json(`/v1/rooms/${roomId}/events?after=0`, {
    token: cara.payload.session.accessToken,
  });
  assert.equal(caraEvents.payload.events.some((event) => event.actorId === bob.payload.user.id && event.type === "reaction"), true);

  const listed = await json("/v1/blocks", { token: alice.payload.session.accessToken });
  assert.equal(listed.payload.blocks.some((person) => person.id === bob.payload.user.id), true);

  const unblocked = await json(`/v1/blocks/${bob.payload.user.id}`, {
    method: "DELETE",
    token: alice.payload.session.accessToken,
  });
  assert.equal(unblocked.status, 200);

  const restored = await json(`/v1/rooms/${roomId}/events?after=0`, {
    token: alice.payload.session.accessToken,
  });
  assert.equal(restored.payload.events.some((event) => event.actorId === bob.payload.user.id && event.type === "reaction"), true);

  const room = await json(`/v1/rooms/${roomId}`, { token: alice.payload.session.accessToken });
  assert.equal(room.payload.room.latest.type, "reaction");
});

test("owner can rename a room, remove a member, and export account data", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const roomId = created.payload.room.id;
  const invite = await json(`/v1/rooms/${roomId}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });

  const bobRename = await json(`/v1/rooms/${roomId}`, {
    method: "PATCH",
    token: bob.payload.session.accessToken,
    body: { name: "Nope" },
  });
  assert.equal(bobRename.status, 403);

  const renamed = await json(`/v1/rooms/${roomId}`, {
    method: "PATCH",
    token: alice.payload.session.accessToken,
    body: { name: "Tonight" },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.payload.room.name, "Tonight");
  assert.equal(renamed.payload.room.members.find((member) => member.id === alice.payload.user.id).role, "owner");

  await json(`/v1/rooms/${roomId}/reactions`, {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { kind: "smile" },
  });
  const history = await json(`/v1/rooms/${roomId}`, { token: alice.payload.session.accessToken });
  assert.equal(history.payload.room.recent[0].payload.kind, "smile");

  const removed = await json(`/v1/rooms/${roomId}/members/remove`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { userId: bob.payload.user.id },
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.payload.room.members.some((member) => member.id === bob.payload.user.id), false);

  const exported = await json("/v1/me/export", { token: alice.payload.session.accessToken });
  assert.equal(exported.status, 200);
  assert.equal(exported.payload.user.displayName, "Alice");
  assert.equal(exported.payload.rooms.some((room) => room.id === roomId && room.name === "Tonight"), true);
});

test("a reminder can be addressed to one room member", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const cara = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Cara" } });
  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const roomId = created.payload.room.id;
  for (const person of [bob, cara]) {
    const invite = await json(`/v1/rooms/${roomId}/invites`, {
      method: "POST",
      token: alice.payload.session.accessToken,
    });
    await json("/v1/invites/accept", {
      method: "POST",
      token: person.payload.session.accessToken,
      body: { code: invite.payload.invite.code },
    });
  }

  const personal = await json(`/v1/rooms/${roomId}/reminders`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { title: "Call Bob", dueAt: Date.now() + 60_000, assigneeId: bob.payload.user.id },
  });
  assert.equal(personal.status, 201);
  assert.equal(personal.payload.reminder.assigneeId, bob.payload.user.id);
  assert.equal(personal.payload.reminder.assigneeName, "Bob");

  const bobList = await json(`/v1/rooms/${roomId}/reminders`, { token: bob.payload.session.accessToken });
  const caraList = await json(`/v1/rooms/${roomId}/reminders`, { token: cara.payload.session.accessToken });
  assert.equal(bobList.payload.reminders.some((item) => item.id === personal.payload.reminder.id), true);
  assert.equal(caraList.payload.reminders.some((item) => item.id === personal.payload.reminder.id), false);

  const blocked = await json(`/v1/reminders/${personal.payload.reminder.id}/complete`, {
    method: "POST",
    token: cara.payload.session.accessToken,
  });
  assert.equal(blocked.status, 403);

  const done = await json(`/v1/reminders/${personal.payload.reminder.id}/complete`, {
    method: "POST",
    token: bob.payload.session.accessToken,
  });
  assert.equal(done.status, 200);
  assert.equal(done.payload.reminder.status, "done");
});

test("a companion session belongs to the same account and sign-out ends both", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const companion = await json("/v1/auth/companion", {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  assert.equal(companion.status, 201);
  assert.equal(companion.payload.user.id, alice.payload.user.id);
  assert.notEqual(companion.payload.session.accessToken, alice.payload.session.accessToken);

  const phoneMe = await json("/v1/me", { token: alice.payload.session.accessToken });
  const watchMe = await json("/v1/me", { token: companion.payload.session.accessToken });
  assert.equal(phoneMe.payload.user.id, watchMe.payload.user.id);

  const signedOut = await json("/v1/auth/signout", {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  assert.equal(signedOut.status, 200);
  const phoneAfter = await json("/v1/me", { token: alice.payload.session.accessToken });
  const watchAfter = await json("/v1/me", { token: companion.payload.session.accessToken });
  assert.equal(phoneAfter.status, 401);
  assert.equal(watchAfter.status, 401);
});

test("a watch handoff code signs the paired watch into the same account once", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const created = await json("/v1/auth/watch-handoff", {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  assert.equal(created.status, 201);
  assert.equal(created.payload.code.length, 6);

  const claimed = await json("/v1/auth/watch-handoff/claim", {
    method: "POST",
    body: { code: created.payload.code.toLowerCase() },
  });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.payload.user.id, alice.payload.user.id);
  assert.notEqual(claimed.payload.session.accessToken, alice.payload.session.accessToken);

  const watchMe = await json("/v1/me", { token: claimed.payload.session.accessToken });
  assert.equal(watchMe.payload.user.id, alice.payload.user.id);

  const reused = await json("/v1/auth/watch-handoff/claim", {
    method: "POST",
    body: { code: created.payload.code },
  });
  assert.equal(reused.status, 404);

  const status = await json("/v1/auth/watch-handoff", { token: alice.payload.session.accessToken });
  assert.equal(status.status, 200);
  assert.equal(status.payload.claimed, true);
  assert.equal(status.payload.code, null);

  const again = await json("/v1/auth/watch-handoff", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: {},
  });
  assert.equal(again.status, 201);
  const kept = await json("/v1/auth/watch-handoff", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: {},
  });
  assert.equal(kept.status, 200);
  assert.equal(kept.payload.code, again.payload.code);
});

test("a tap and a new feeling reach the partner, and live heart rate stays behind consent", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Us" },
  });
  const roomId = created.payload.room.id;
  const invite = await json(`/v1/rooms/${roomId}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });

  const feeling = await json(`/v1/rooms/${roomId}/reactions`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { kind: "hug" },
  });
  assert.equal(feeling.status, 201);

  const tap = await json(`/v1/rooms/${roomId}/taps`, {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { intensity: 3 },
  });
  assert.equal(tap.status, 201);
  assert.equal(tap.payload.event.payload.intensity, 3);

  const blocked = await json("/v1/health/live", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { partnerId: bob.payload.user.id, bpm: 128 },
  });
  assert.equal(blocked.status, 403);

  const consent = await json("/v1/health/consent", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { partnerId: bob.payload.user.id, metric: "liveHeartRate", granted: true },
  });
  assert.equal(consent.status, 200);

  const published = await json("/v1/health/live", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { partnerId: bob.payload.user.id, bpm: 128 },
  });
  assert.equal(published.status, 200);

  const seen = await json(`/v1/health/live?partnerId=${alice.payload.user.id}`, {
    token: bob.payload.session.accessToken,
  });
  assert.equal(seen.status, 200);
  assert.equal(seen.payload.heart.bpm, 128);
});

test("stickers can be reshaped and erased, and touches are shared", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const created = await json("/v1/rooms", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { name: "Canvas" },
  });
  const roomId = created.payload.room.id;
  const invite = await json(`/v1/rooms/${roomId}/invites`, {
    method: "POST",
    token: alice.payload.session.accessToken,
  });
  await json("/v1/invites/accept", {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { code: invite.payload.invite.code },
  });
  const placed = await json(`/v1/rooms/${roomId}/canvas`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { type: "stamp", stampId: "st1", emoji: "🫶", x: 0.4, y: 0.5, scale: 1, rotation: 0, stretchX: 1, stretchY: 1 },
  });
  assert.equal(placed.status, 201);
  const updated = await json(`/v1/rooms/${roomId}/canvas`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { type: "stamp.update", stampId: "st1", x: 0.6, y: 0.3, scale: 1.4, rotation: 0.5, stretchX: 1.3, stretchY: 0.8 },
  });
  assert.equal(updated.status, 201);
  let canvas = await json(`/v1/rooms/${roomId}/canvas`, { token: bob.payload.session.accessToken });
  assert.equal(canvas.payload.canvas.stamps[0].x, 0.6);
  assert.equal(canvas.payload.canvas.stamps[0].stretchX, 1.3);
  const erased = await json(`/v1/rooms/${roomId}/canvas`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { type: "stamp.erase", stampId: "st1" },
  });
  assert.equal(erased.status, 201);
  canvas = await json(`/v1/rooms/${roomId}/canvas`, { token: bob.payload.session.accessToken });
  assert.equal(canvas.payload.canvas.stamps.length, 0);
  const touch = await json(`/v1/rooms/${roomId}/touches`, {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { phase: "begin", gesture: "hold", x: 0.2, y: 0.8, intensity: 0.7 },
  });
  assert.equal(touch.status, 201);
  for (const phase of ["begin", "move", "end"]) {
    const beat = await json(`/v1/rooms/${roomId}/touches`, {
      method: "POST",
      token: alice.payload.session.accessToken,
      body: { phase, gesture: "beat", x: 0.5, y: 0.5, intensity: 0.8 },
    });
    assert.equal(beat.status, 201);
  }
  const heard = await json(`/v1/rooms/${roomId}/poll?after=0&wait=0`, { token: bob.payload.session.accessToken });
  assert.deepEqual(
    heard.payload.events.filter((event) => event.payload.gesture === "beat").map((event) => event.payload.phase),
    ["begin", "move", "end"],
  );
  const feeling = await json(`/v1/rooms/${roomId}/reactions`, {
    method: "POST",
    token: bob.payload.session.accessToken,
    body: { kind: "heartHands" },
  });
  assert.equal(feeling.status, 201);
});

test("presence heartbeat marks the user online", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const beat = await json("/v1/presence/heartbeat", {
    method: "POST",
    token: alice.payload.session.accessToken,
    body: { availability: "available", appState: "active" },
  });
  assert.equal(beat.status, 200);
  assert.equal(beat.payload.presence.state, "online");
});

test("waiting live listeners get audio at once, and never their own or a blocked person's", async () => {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const aliceToken = alice.payload.session.accessToken;
  const bobToken = bob.payload.session.accessToken;
  const created = await json("/v1/rooms", { method: "POST", token: aliceToken, body: { name: "Us" } });
  const roomId = created.payload.room.id;
  const invite = await json(`/v1/rooms/${roomId}/invites`, { method: "POST", token: aliceToken });
  await json("/v1/invites/accept", { method: "POST", token: bobToken, body: { code: invite.payload.invite.code } });
  await json(`/v1/rooms/${roomId}/live/join`, { method: "POST", token: aliceToken, body: {} });

  const talk = (text) => fetch(`${base}/v1/rooms/${roomId}/live/chunk`, {
    method: "POST",
    headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/octet-stream" },
    body: Buffer.from(text),
  });
  const listen = (token, after, wait) => json(`/v1/rooms/${roomId}/live/chunks?after=${after}&wait=${wait}`, { token });

  const waiting = listen(bobToken, 0, 5_000).then((result) => ({ ...result, at: Date.now() }));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const sentAt = Date.now();
  assert.equal((await talk("hello")).status, 201);
  const heard = await waiting;
  assert.ok(heard.at - sentAt < 1_000, `heard after ${heard.at - sentAt} ms`);
  assert.equal(heard.payload.chunks.length, 1);
  assert.equal(Buffer.from(heard.payload.chunks[0].audio, "base64").toString(), "hello");
  assert.equal(heard.payload.chunks[0].userId, alice.payload.user.id);

  const own = await listen(aliceToken, 0, 50);
  assert.deepEqual(own.payload.chunks, []);
  const nothingNew = await listen(bobToken, heard.payload.chunks[0].seq, 50);
  assert.deepEqual(nothingNew.payload.chunks, []);

  await json("/v1/blocks", { method: "POST", token: bobToken, body: { userId: alice.payload.user.id } });
  await talk("blocked");
  const afterBlock = await listen(bobToken, 0, 50);
  assert.deepEqual(afterBlock.payload.chunks, []);
});

async function pair() {
  const alice = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Alice" } });
  const bob = await json("/v1/auth/dev", { method: "POST", body: { displayName: "Bob" } });
  const a = { id: alice.payload.user.id, token: alice.payload.session.accessToken };
  const b = { id: bob.payload.user.id, token: bob.payload.session.accessToken };
  const { payload } = await json("/v1/rooms", { method: "POST", token: a.token, body: { name: "Us" } });
  const roomId = payload.room.id;
  const invite = await json(`/v1/rooms/${roomId}/invites`, { method: "POST", token: a.token });
  await json("/v1/invites/accept", { method: "POST", token: b.token, body: { code: invite.payload.invite.code } });
  const at = (who, page, device, appState = "active", availability = "available") => json("/v1/presence/heartbeat", {
    method: "POST", token: who.token, body: { roomId, availability, appState, page, device },
  });
  const seen = async (viewer, who) => (await json(`/v1/rooms/${roomId}`, { token: viewer.token })).payload.room.members.find((m) => m.id === who.id);
  return { a, b, roomId, at, seen };
}

test("a partner sees the current page at once, unless the person is hidden or blocked", async () => {
  const { a, b, roomId, at, seen } = await pair();
  await at(b, "us", "phone");
  assert.equal((await seen(a, b)).presence.page, "us");

  const { payload: room } = await json(`/v1/rooms/${roomId}`, { token: a.token });
  const waiting = json(`/v1/rooms/${roomId}/poll?after=${room.room.revision}`, { token: a.token });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await at(b, "draw", "phone");
  const event = (await waiting).payload.events[0];
  assert.equal(event.type, "presence");
  assert.equal(event.payload.page, "draw");

  // Coming back after a silent timeout is announced, even on the same page.
  const timeout = config.presenceTimeoutSec;
  config.presenceTimeoutSec = 0.05;
  await new Promise((resolve) => setTimeout(resolve, 100));
  const back = json(`/v1/rooms/${roomId}/poll?after=${room.room.revision}`, { token: a.token });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await at(b, "draw", "phone");
  assert.equal((await back).payload.events[0]?.type, "presence");
  config.presenceTimeoutSec = timeout;

  await at(b, "nonsense", "phone");
  assert.equal((await seen(a, b)).presence.page, null);
  // Closing one device leaves the other one as the current place.
  await at(b, "talk", "watch");
  await at(b, "draw", "phone", "inactive");
  assert.equal((await seen(a, b)).presence.page, "talk");
  await at(b, "talk", "watch", "inactive");
  assert.notEqual((await seen(a, b)).presence.state, "online");

  await at(b, "draw", "phone", "active", "hidden");
  assert.equal((await seen(a, b)).presence.page ?? null, null);
  await at(b, "draw", "phone", "active", "available");
  await json("/v1/blocks", { method: "POST", token: a.token, body: { userId: b.id } });
  assert.equal((await seen(a, b)).presence.page ?? null, null);
});

test("live voice reaches someone who never joined, unless they muted the speaker", async () => {
  const { a, b, roomId, at, seen } = await pair();
  await at(a, "talk", "phone");
  await json(`/v1/rooms/${roomId}/live/join`, { method: "POST", token: a.token, body: { device: "phone" } });
  const talk = () => fetch(`${base}/v1/rooms/${roomId}/live/chunk`, {
    method: "POST", headers: { authorization: `Bearer ${a.token}`, "content-type": "application/octet-stream" }, body: Buffer.from("hi"),
  });
  const heard = async () => (await json(`/v1/rooms/${roomId}/live/chunks?after=0&wait=50`, { token: b.token })).payload.chunks.length;
  await talk();
  assert.equal(await heard(), 1);
  const mute = (muted) => json("/v1/voice-mutes", { method: "PUT", token: b.token, body: { userId: a.id, muted } });
  assert.equal((await mute(true)).status, 200);
  assert.equal(await heard(), 0);
  assert.equal((await seen(b, a)).voiceMuted, true);
  await mute(false);
  assert.equal(await heard(), 1);

  // A mute is for one conversation. The next one is heard again, and who talks back also listens.
  const live = (who, what) => json(`/v1/rooms/${roomId}/live${what}`, { method: what ? "POST" : "GET", token: who.token, body: what ? { device: "phone" } : undefined });
  await mute(true);
  assert.deepEqual((await live(b, "")).payload.live.muted, [a.id]);
  assert.deepEqual((await live(a, "")).payload.live.muted, []);
  await live(a, "/leave");
  await live(a, "/join");
  assert.deepEqual((await live(b, "")).payload.live.muted, []);
  assert.equal((await seen(b, a)).voiceMuted, false);
  await mute(true);
  await at(b, "talk", "phone");
  assert.deepEqual((await live(b, "/join")).payload.live.muted, []);
  await mute(true);
  await live(a, "/join");
  assert.deepEqual((await live(b, "")).payload.live.muted, [a.id]);
  await live(b, "/leave");

  // Closing the app ends live voice on that device.
  await at(a, "talk", "phone", "inactive");
  assert.deepEqual((await json(`/v1/rooms/${roomId}/live`, { token: b.token })).payload.live.participants, []);
});

test("notifications are sent to Apple, name the sender, and do not repeat for every touch", async () => {
  const { a, b, roomId, at } = await pair();
  const device = `token-${b.id}`;
  await json("/v1/devices", { method: "POST", token: b.token, body: { token: device, platform: "watch" } });
  const got = async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return pushes.filter((push) => push.token === device);
  };
  const touch = (phase) => json(`/v1/rooms/${roomId}/touches`, { method: "POST", token: a.token, body: { phase, gesture: "press", x: 0.5, y: 0.5, intensity: 0.5 } });
  await touch("begin");
  await touch("move");
  await touch("end");
  await touch("begin");
  let list = await got();
  assert.equal(list.length, 1);
  assert.equal(list[0].aps.alert.body, "Alice is touching the canvas.");
  assert.equal(list[0].page, "draw");
  assert.equal(list[0].topic, "app.soulbeat.phone.watchapp");
  assert.match(list[0].auth, /^bearer .+\..+\..+/);

  // Live voice is already heard while the app is open, so only a closed app gets a notification.
  await at(b, "us", "watch");
  await json(`/v1/rooms/${roomId}/live/join`, { method: "POST", token: a.token, body: {} });
  assert.equal((await got()).length, 1);
  await json(`/v1/rooms/${roomId}/reactions`, { method: "POST", token: a.token, body: { kind: "kiss" } });
  assert.equal((await got()).length, 2);
});

test("only urgent notifications are time-sensitive, and only on devices that asked for it", async () => {
  const { a, b, roomId } = await pair();
  const device = `urgent-${b.id}`;
  const register = (timeSensitive) => json("/v1/devices", { method: "POST", token: b.token, body: { token: device, platform: "ios", timeSensitive } });
  const levels = async (kind) => {
    const before = pushes.filter((push) => push.token === device).length;
    await json(`/v1/rooms/${roomId}/${kind === "attention" ? "attention" : "reactions"}`, { method: "POST", token: a.token, body: { kind } });
    await new Promise((resolve) => setTimeout(resolve, 150));
    return pushes.filter((push) => push.token === device).slice(before).map((push) => push.aps["interruption-level"]);
  };
  await register(true);
  assert.deepEqual(await levels("kiss"), [undefined]);
  assert.deepEqual(await levels("attention"), ["time-sensitive"]);
  await register(false);
  assert.deepEqual(await levels("attention"), [undefined]);
});

test("requests from the internet need the server key", async () => {
  const ask = (path, headers = {}, options = {}) => fetch(`${base}${path}`, { ...options, headers: { "cf-connecting-ip": "203.0.113.9", "content-type": "application/json", ...headers } });
  const signIn = { method: "POST", body: JSON.stringify({ displayName: "Away" }) };
  assert.equal((await ask("/health")).status, 200);
  assert.equal((await ask("/v1/auth/dev", {}, signIn)).status, 403);
  assert.equal((await ask("/v1/auth/dev", { "x-soulbeat-key": "test-kez" }, signIn)).status, 403);
  assert.equal((await fetch(`${base}/v1/auth/dev`, { ...signIn, headers: { "x-forwarded-for": "203.0.113.9" } })).status, 403);
  const signedIn = await ask("/v1/auth/dev", { "x-soulbeat-key": "test-key" }, signIn);
  assert.equal(signedIn.status, 201);
  const token = (await signedIn.json()).session.accessToken;
  assert.equal((await ask("/v1/me", { authorization: `Bearer ${token}` })).status, 403);

  assert.equal((await json("/v1/server")).status, 401);
  const info = await json("/v1/server", { token });
  assert.deepEqual(info.payload, { home: "http://10.0.0.2:8787", away: "https://x.trycloudflare.com", key: "test-key" });
});

test("the server key is private and stays the same", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hugsper-key-"));
  const key = loadServerKey(dataDir);
  assert.ok(key.length >= 24);
  assert.equal(loadServerKey(dataDir), key);
  assert.equal(statSync(join(dataDir, "server-key")).mode & 0o777, 0o600);
  const item = (address, internal = false) => [{ family: "IPv4", address, internal }];
  assert.equal(homeAddress(8787, { lo0: item("127.0.0.1", true), utun3: item("10.8.0.2"), en0: item("192.168.1.5") }), "http://192.168.1.5:8787");
  assert.equal(homeAddress(8787, { lo0: item("127.0.0.1", true) }), null);
});

test("the tunnel shares its address only once it works, and reopens", async () => {
  const command = join(mkdtempSync(join(tmpdir(), "hugsper-tunnel-")), "cloudflared");
  writeFileSync(command, '#!/bin/sh\necho "POST https://api.trycloudflare.com/tunnel" >&2\necho "https://soft-light.trycloudflare.com" >&2\necho "Registered tunnel connection" >&2\nsleep 0.3\n');
  chmodSync(command, 0o755);
  const seen = [];
  let checked = 0;
  let tunnel;
  await new Promise((resolve) => {
    tunnel = openTunnel({
      port: 1, command,
      isReady: async () => { checked += 1; return true; },
      onChange: (change) => { seen.push(change); if (seen.filter((item) => item.state === "ready").length === 2) resolve(); },
    });
  });
  tunnel.close();
  assert.equal(checked, 2);
  assert.deepEqual(seen.map((item) => item.state), ["connecting", "ready", "failed", "connecting", "ready"]);
  assert.equal(seen[1].url, "https://soft-light.trycloudflare.com");
  assert.equal(seen[2].url, null);

  const missing = await new Promise((resolve) => {
    const other = openTunnel({ port: 1, command: "/nowhere/cloudflared", onChange: (change) => { if (change.state === "failed") { other.close(); resolve(change); } } });
  });
  assert.match(missing.message, /not installed/);
});

test("the owner's own tunnel keeps its address, and its token stays out of the arguments", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hugsper-tunnel-")), command = join(dataDir, "cloudflared");
  assert.equal(ownTunnel(dataDir), null);
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ tunnelUrl: "http://home.example.com", tunnelToken: "secret" }));
  assert.equal(ownTunnel(dataDir), null);
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ tunnelUrl: "https://home.example.com/", tunnelToken: "secret" }));
  writeFileSync(command, `#!/bin/sh\necho "$* $TUNNEL_TOKEN" > "${join(dataDir, "said")}"\necho "Registered tunnel connection" >&2\nsleep 2\n`);
  chmodSync(command, 0o755);
  const url = await new Promise((resolve) => {
    const tunnel = openTunnel({ port: 1, own: ownTunnel(dataDir), command, isReady: async () => true, onChange: (change) => { if (change.state === "ready") { tunnel.close(); resolve(change.url); } } });
  });
  assert.equal(url, "https://home.example.com");
  assert.equal(readFileSync(join(dataDir, "said"), "utf8").trim(), "tunnel --no-autoupdate run secret");
});

test("a quick tunnel serves until the owner's address leads here", async () => {
  const opened = [], seen = [], closed = [];
  let works = false;
  const open = (options) => {
    const name = options.own ? "own" : "quick";
    opened.push(name);
    if (options.own) options.isReady("https://home.example.com", () => false).then(() => options.onChange({ state: "ready", url: "https://home.example.com" }));
    else options.onChange({ state: "ready", url: "https://quick.example.com" });
    return { close: () => closed.push(name), options };
  };
  const reach = keepReachable({ port: 1, own: { url: "https://home.example.com", token: "x" }, open, patience: 20, answers: async () => works, onChange: (change) => seen.push(change.url) });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual([opened, seen], [["own", "quick"], ["https://quick.example.com"]]);
  works = true;
  await new Promise((resolve) => setTimeout(resolve, 5_100));
  assert.equal(seen.at(-1), "https://home.example.com");
  reach.close();
  assert.deepEqual(closed.sort(), ["own", "quick"]);
});

async function pairUp() {
  const people = [];
  for (const displayName of ["Alice", "Bob"]) {
    const { payload } = await json("/v1/auth/dev", { method: "POST", body: { displayName } });
    people.push({ id: payload.user.id, token: payload.session.accessToken });
  }
  const [alice, bob] = people;
  const roomId = (await json("/v1/rooms", { method: "POST", token: alice.token, body: { name: "Us" } })).payload.room.id;
  const { invite } = (await json(`/v1/rooms/${roomId}/invites`, { method: "POST", token: alice.token })).payload;
  await json("/v1/invites/accept", { method: "POST", token: bob.token, body: { code: invite.code } });
  return { alice, bob, roomId };
}

const share = (from, to, metric, granted = true) => json("/v1/health/consent", { method: "POST", token: from.token, body: { partnerId: to.id, metric, granted } });

test("health metrics sent one at a time add up, and the partner hears about them", async () => {
  const { alice, bob, roomId } = await pairUp();
  const day = "2026-12-26";
  for (const metric of ["steps", "stand", "sit", "heartRate"]) await share(alice, bob, metric);
  const send = (body) => json("/v1/health/summary", { method: "POST", token: alice.token, body: { partnerId: bob.id, day, ...body } });
  const read = async () => (await json(`/v1/health/summary?ownerId=${alice.id}&day=${day}`, { token: bob.token })).payload;
  assert.deepEqual(await read(), { summary: null, shared: ["heartRate", "sit", "stand", "steps"] });

  const waiting = json(`/v1/rooms/${roomId}/poll?after=999999`, { token: bob.token });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await send({ steps: 5000 });
  assert.equal((await waiting).payload.events[0].type, "health");
  await send({ standMinutes: 90 });
  await send({ sitMinutes: 400 });
  await send({ heartRate: { avg: 72 } });
  await send({ steps: 1200 }); // The other device saw fewer steps.
  const { summary } = await read();
  assert.deepEqual([summary.steps, summary.standMinutes, summary.sitMinutes, summary.heartRate.avg], [5000, 90, 400, 72]);

  await share(alice, bob, "sit", false);
  const after = await read();
  assert.equal(after.summary.sitMinutes, undefined);
  assert.equal(after.summary.steps, 5000);
  assert.deepEqual(after.shared, ["heartRate", "stand", "steps"]);
});

test("the day status joins both devices, and each switch covers its own part", async () => {
  const { alice, bob } = await pairUp();
  const day = "2026-12-26";
  const send = (body) => json("/v1/health/summary", { method: "POST", token: alice.token, body: { partnerId: bob.id, day, ...body } });
  const read = async () => (await json(`/v1/health/summary?ownerId=${alice.id}&day=${day}`, { token: bob.token })).payload.summary;
  const minutesAgo = (time) => Math.round((Date.now() - time) / 60_000);
  await share(alice, bob, "sit");
  assert.equal((await send({ active: { run: 20 }, moving: "run", movingMinutes: 5 })).status, 403);
  await send({ stillMinutes: 45 });
  await send({ stillMinutes: 180 }); // An iPhone on a table saw less than the watch.
  assert.equal(minutesAgo((await read()).stillSince), 45);
  assert.equal((await read()).active, undefined);

  await share(alice, bob, "active");
  await send({ active: { run: 20, swim: 30, swimMeters: 800, fly: 9, walk: -4 }, moving: "run", movingMinutes: 5 });
  await send({ active: { run: 12, walk: 40 } });
  const both = await read();
  assert.deepEqual(both.active, { run: 20, swim: 30, swimMeters: 800, walk: 40 });
  assert.equal(both.moving.kind, "run");
  assert.equal(minutesAgo(both.moving.since), 5);

  await share(alice, bob, "active", false);
  const after = await read();
  assert.deepEqual([after.active, after.moving], [undefined, undefined]);
  assert.equal(minutesAgo(after.stillSince), 45);
});

test("distance needs both people, and positions stay on the server", async () => {
  const { alice, bob, roomId } = await pairUp();
  const seen = async (viewer, other) => (await json(`/v1/rooms/${roomId}`, { token: viewer.token })).payload.room.members.find((member) => member.id === other.id).nearness;
  const at = (person, latitude) => json("/v1/nearness", { method: "POST", token: person.token, body: { latitude, longitude: 13.4, accuracy: 20 } });
  const choose = (person, other, on) => json("/v1/nearness/share", { method: "PUT", token: person.token, body: { partnerId: other.id, on } });
  assert.deepEqual((await at(alice, 52.5)).payload, { sharing: false });
  await choose(alice, bob, true);
  await at(alice, 52.5);
  assert.deepEqual(await seen(bob, alice), { mine: false, theirs: true });
  assert.deepEqual(await seen(alice, bob), { mine: true, theirs: false });

  await choose(bob, alice, true);
  await at(bob, 52.6);
  const view = await seen(bob, alice);
  assert.deepEqual([view.together, view.meters], [false, 11_000]);
  assert.ok(!JSON.stringify((await json(`/v1/rooms/${roomId}`, { token: bob.token })).payload).includes("latitude"));
  assert.equal((await at(bob, 200)).status, 400);
  assert.equal((await choose(bob, { id: "stranger" }, true)).status, 403);

  await json("/v1/me", { method: "PATCH", token: alice.token, body: { availability: "hidden" } });
  assert.deepEqual(await seen(bob, alice), { mine: true, theirs: false });
  await json("/v1/me", { method: "PATCH", token: alice.token, body: { availability: "available" } });
  assert.equal((await json("/v1/me/export", { token: alice.token })).payload.position.latitude, 52.5);
  await choose(alice, bob, false);
  assert.equal((await json("/v1/me/export", { token: alice.token })).payload.position, null);
  assert.equal((await seen(bob, alice)).meters, undefined);
});

test("leaving and coming back are said once, and going out together is not leaving", () => {
  const db = openDatabase(mkdtempSync(join(tmpdir(), "hugsper-near-")));
  let clock = Date.parse("2026-12-26T12:00:00Z");
  const said = [];
  for (const user of ["a", "b"]) db.prepare("INSERT INTO users (id, display_name, created_at) VALUES (?, ?, 0)").run(user, user);
  for (const [owner, partner] of [["a", "b"], ["b", "a"]]) db.prepare("INSERT INTO place_shares VALUES (?, ?)").run(owner, partner);
  const near = createNearness({
    db, now: () => clock, blockedEitherWay: () => false, sharedRoom: () => "room", publishTo: () => {}, allow: () => true,
    appendEvent: (_, actor, type, { to }) => said.push(`${actor} ${type} > ${to}`),
  });
  const metres = (count) => 52.5 + count / 111_195;
  const at = (person, count) => near.report(person, { latitude: metres(count), longitude: 13.4, accuracy: 20 });
  const wait = (minutes) => { for (let i = 0; i < minutes * 2; i += 1) { clock += 30_000; near.sweep(); } };
  const heard = () => said.splice(0);

  at("a", 0); at("b", 30);
  assert.deepEqual(heard(), []);
  assert.equal(near.view("a", "b").together, true);

  // Past the first border only: still together.
  wait(30); at("b", 260); wait(10);
  assert.deepEqual(heard(), []);

  // One goes. It is said once, after a short wait, and only to the one who stays.
  at("b", 900); wait(3);
  assert.deepEqual(heard(), []);
  wait(3); at("b", 5000); wait(20);
  assert.deepEqual(heard(), ["b near.left > a"]);
  assert.equal(near.view("a", "b").meters, 5000);

  // Between the borders is not back yet.
  at("b", 250); wait(5);
  assert.deepEqual(heard(), []);
  at("b", 100); at("b", 80); wait(5);
  assert.deepEqual(heard().sort(), ["a near.arrived > b", "b near.arrived > a"]);

  // A quick trip to the car.
  wait(20); at("b", 400); wait(2); at("b", 20); wait(10);
  assert.deepEqual(heard(), []);

  // In one car, reporting at different moments.
  wait(20);
  for (let km = 1; km <= 30; km += 1) { at("a", km * 1000); wait(0.5); at("b", km * 1000 + 500); wait(0.5); }
  assert.deepEqual(heard(), []);
  at("a", 31_000); at("b", 31_010); wait(30);
  assert.deepEqual(heard(), []);

  // Silence is not distance.
  wait(200);
  assert.equal(near.view("a", "b").meters, undefined);
  assert.deepEqual(heard(), []);
});

test("care tells only the person who asked, only with consent, and not again and again", async () => {
  const { alice, bob, roomId } = await pairUp();
  const day = "2026-12-26";
  const rule = (who, body) => json("/v1/care", { method: "PUT", token: who.token, body });
  const care = async (who, other) => (await json(`/v1/care?partnerId=${other.id}`, { token: who.token })).payload;
  const heart = (latest, at = Date.now()) => json("/v1/health/summary", { method: "POST", token: alice.token, body: { partnerId: bob.id, day, steps: 9000, stillMinutes: 130, heartRate: { latest, at } } });
  const told = async (who) => (await json(`/v1/rooms/${roomId}/events?after=0`, { token: who.token })).payload.events.filter((event) => event.type === "care.alert");

  assert.equal((await rule(bob, { subjectId: alice.id, kind: "heartHigh", value: 120, enabled: true })).status, 403);
  await share(alice, bob, "heartRate");
  await share(alice, bob, "steps");
  assert.equal((await rule(bob, { subjectId: alice.id, kind: "heartHigh", value: 120, enabled: true })).status, 200);
  assert.equal((await rule(bob, { subjectId: alice.id, kind: "steps", value: 8000, enabled: true })).status, 200);
  assert.equal((await rule(bob, { subjectId: alice.id, kind: "toString", value: 1, enabled: true })).status, 400);
  assert.deepEqual((await care(alice, bob)).aboutMe.map((item) => item.kind).sort(), ["heartHigh", "steps"]);

  await heart(150, Date.now() - 60 * 60_000); // Too old to mean anything now.
  assert.deepEqual((await told(bob)).map((event) => event.payload.kind), ["steps"]);
  await heart(110);
  await heart(131);
  await heart(140);
  const events = await told(bob);
  assert.deepEqual(events.map((event) => [event.payload.kind, event.payload.reading]), [["steps", 9000], ["heartHigh", 131]]);
  assert.deepEqual(await told(alice), []);
  assert.equal((await care(bob, alice)).alerts.length, 2);

  await share(alice, bob, "heartRate", false);
  const later = await care(bob, alice);
  assert.deepEqual(later.alerts.map((alert) => alert.kind), ["steps"]);
  assert.deepEqual(later.available, ["steps"]);
  assert.equal(later.rules.find((item) => item.kind === "heartHigh").enabled, false);

  // About oneself, no sharing is needed, and only one of two devices speaks up.
  assert.equal((await rule(alice, { subjectId: alice.id, kind: "still", value: 60, enabled: true })).status, 200);
  const claim = async (reading) => (await json("/v1/care/alerts", { method: "POST", token: alice.token, body: { kind: "still", reading, day } })).payload.alert;
  assert.deepEqual([await claim(30), await claim(61), await claim(62)], [false, true, false]);
});

test("a repeating reminder moves on, can be changed, and can be deleted", async () => {
  const { alice, bob, roomId } = await pairUp();
  const monday = Date.UTC(2030, 0, 7, 8);
  const made = await json(`/v1/rooms/${roomId}/reminders`, {
    method: "POST", token: alice.token,
    body: { title: "Water the plants", dueAt: monday, repeat: { unit: "day", every: 2 }, timeZone: "Europe/Berlin" },
  });
  const { reminder } = made.payload;
  assert.deepEqual(reminder.repeat, { unit: "day", every: 2 });
  assert.equal(reminder.upcoming.length, 6);
  const done = await json(`/v1/reminders/${reminder.id}/complete`, { method: "POST", token: bob.token });
  assert.equal(done.payload.reminder.status, "open");
  assert.equal(done.payload.reminder.dueAt, Date.UTC(2030, 0, 9, 8));

  const changed = await json(`/v1/reminders/${reminder.id}`, { method: "PATCH", token: alice.token, body: { title: "Water", dueAt: monday, repeat: null } });
  assert.deepEqual([changed.payload.reminder.title, changed.payload.reminder.repeat, changed.payload.reminder.upcoming], ["Water", null, [monday]]);
  assert.equal((await json(`/v1/reminders/${reminder.id}/complete`, { method: "POST", token: alice.token })).payload.reminder.status, "done");
  const bad = await json(`/v1/rooms/${roomId}/reminders`, { method: "POST", token: alice.token, body: { title: "x", dueAt: monday, repeat: { unit: "day", every: 0 } } });
  assert.equal(bad.status, 400);
  assert.equal((await json(`/v1/reminders/${reminder.id}`, { method: "DELETE", token: alice.token })).status, 200);
  assert.deepEqual((await json(`/v1/rooms/${roomId}/reminders`, { token: bob.token })).payload.reminders, []);
});

test("repeats follow the calendar", () => {
  const times = (anchor, unit, every, count, timeZone = "Europe/Berlin", after = anchor - 1) => {
    const found = [];
    while (found.length < count) found.push(nextTime({ anchor, repeat: { unit, every }, timeZone }, found.at(-1) ?? after));
    return found.map((time) => new Date(time).toISOString().slice(0, 16));
  };
  // 9:00 in Berlin stays 9:00 when the clocks change.
  assert.deepEqual(times(Date.UTC(2027, 2, 27, 8), "day", 1, 3), ["2027-03-27T08:00", "2027-03-28T07:00", "2027-03-29T07:00"]);
  assert.deepEqual(times(Date.UTC(2027, 0, 31, 8), "month", 1, 4), ["2027-01-31T08:00", "2027-02-28T08:00", "2027-03-31T07:00", "2027-04-30T07:00"]);
  assert.deepEqual(times(Date.UTC(2028, 1, 29, 8), "year", 1, 2), ["2028-02-29T08:00", "2029-02-28T08:00"]);
  // Saturday waits for Monday, also where the date differs from UTC.
  assert.deepEqual(times(Date.UTC(2027, 0, 2, 8), "weekdays", 1, 2), ["2027-01-04T08:00", "2027-01-05T08:00"]);
  assert.deepEqual(times(Date.UTC(2027, 0, 8, 22), "weekdays", 1, 1, "Asia/Shanghai"), ["2027-01-10T22:00"]);
  assert.deepEqual(times(Date.UTC(2027, 0, 1, 8), "week", 1, 2, "UTC", Date.UTC(2027, 5, 1)), ["2027-06-04T08:00", "2027-06-11T08:00"]);
  assert.deepEqual(times(Date.UTC(2020, 0, 1, 8), "month", 1, 1, "UTC", Date.UTC(2027, 5, 1, 9)), ["2027-07-01T08:00"]);
});

test("anyone can erase anyone's drawing, and undo brings it back", () => {
  const draw = { actorId: "a", type: "stroke.begin", payload: { strokeId: "1", points: [[0, 0]] } };
  const sticker = { actorId: "a", type: "stamp", payload: { stampId: "2", emoji: "x" } };
  const eraseBoth = [
    { actorId: "b", type: "stroke.erase", payload: { strokeId: "1", undoable: true } },
    { actorId: "b", type: "stamp.erase", payload: { stampId: "2", undoable: true } },
  ];
  const undo = { actorId: "b", type: "undo", payload: {} };
  const count = (events) => { const canvas = reduceCanvas(events); return [canvas.strokes.length, canvas.stamps.length]; };
  const all = [draw, sticker, ...eraseBoth];
  assert.deepEqual(count(all), [0, 0]);
  assert.deepEqual(count([...all, undo]), [0, 1]);
  assert.deepEqual(count([...all, undo, undo]), [1, 1]);
  assert.deepEqual(count([...all, undo, { ...undo, type: "redo" }]), [0, 0]);
  // Drawings from before this change look the same as they did.
  assert.deepEqual(count([draw, { ...draw, payload: { strokeId: "3" } }, { actorId: "a", type: "stroke.erase", payload: { strokeId: "1" } }, { ...undo, actorId: "a" }]), [0, 0]);
});

test("on the canvas, what comes later lies on top", () => {
  const line = (strokeId) => ({ actorId: "a", type: "stroke.begin", payload: { strokeId, points: [[0, 0]] } });
  const sticker = (stampId) => ({ actorId: "b", type: "stamp", payload: { stampId, emoji: "x" } });
  const layers = (canvas) => [...canvas.strokes, ...canvas.stamps].sort((a, b) => a.order - b.order).map((item) => item.id).join("");
  const first = reduceCanvas([line("1"), sticker("2"), line("3"), sticker("4"), { actorId: "b", type: "stamp.update", payload: { stampId: "2", x: 0.9 } }]);
  assert.equal(layers(first), "1234");
  // Opened again from the archive, new things still go on top.
  assert.equal(layers(reduceCanvas([line("5"), sticker("6")], first)), "123456");
  // A drawing kept before layers existed looks the same, with its stickers above its lines.
  const old = { strokes: [{ id: "1", points: [] }, { id: "2", points: [] }], stamps: [{ id: "3", emoji: "x" }] };
  assert.equal(layers(reduceCanvas([line("4")], old)), "1234");
});

test("an older database keeps its reminders and its heart alert", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hugsper-old-"));
  const old = openDatabase(dataDir);
  old.exec(`
    DROP TABLE reminders; DROP TABLE care_rules;
    CREATE TABLE reminders (id TEXT PRIMARY KEY, room_id TEXT, created_by TEXT, title TEXT, due_at INTEGER, status TEXT, snooze_until INTEGER, updated_at INTEGER, assignee_id TEXT);
    CREATE TABLE heart_alerts (user_id TEXT, partner_id TEXT, threshold INTEGER, last_alert_at INTEGER);
    INSERT INTO users (id, display_name, created_at) VALUES ('a', 'A', 1), ('b', 'B', 1);
    INSERT INTO rooms (id, name, created_at) VALUES ('r', 'Us', 1);
    INSERT INTO reminders VALUES ('m', 'r', 'a', 'Keep me', 5, 'open', NULL, 1, NULL);
    INSERT INTO heart_alerts VALUES ('a', 'b', 130, NULL);
  `);
  old.close();
  const db = openDatabase(dataDir);
  assert.deepEqual({ ...db.prepare("SELECT title, repeat FROM reminders").get() }, { title: "Keep me", repeat: null });
  assert.deepEqual({ ...db.prepare("SELECT kind, value, enabled FROM care_rules").get() }, { kind: "heartHigh", value: 130, enabled: 1 });
  db.close();
  openDatabase(dataDir).close();
});

test("a shared note can be ticked by both, archived, and used again", async () => {
  const { alice, bob, roomId } = await pairUp();
  const call = (who, method, path, body) => json(path, { method, token: who.token, body });
  const made = await call(alice, "POST", `/v1/rooms/${roomId}/notes`, { title: "Shopping", items: ["Milk\nBread", " ", "Eggs"] });
  assert.equal(made.status, 201);
  const { note } = made.payload;
  assert.deepEqual(note.items.map((item) => item.text), ["Milk", "Bread", "Eggs"]);

  // Both tick at the same time, and neither tick is lost.
  await Promise.all([
    call(alice, "PATCH", `/v1/notes/${note.id}/items/${note.items[0].id}`, { done: true }),
    call(bob, "PATCH", `/v1/notes/${note.id}/items/${note.items[1].id}`, { done: true }),
  ]);
  await call(bob, "POST", `/v1/notes/${note.id}/items`, { items: ["Tea"] });
  const read = async () => (await call(bob, "GET", `/v1/rooms/${roomId}/notes`)).payload.notes[0];
  assert.deepEqual((await read()).items.map((item) => [item.text, item.doneBy]), [["Milk", alice.id], ["Bread", bob.id], ["Eggs", null], ["Tea", null]]);

  await call(alice, "PATCH", `/v1/notes/${note.id}`, { body: "Near the station", was: "" });
  const clash = await call(bob, "PATCH", `/v1/notes/${note.id}`, { body: "Pay in cash", was: "" });
  assert.deepEqual([clash.status, clash.payload.note.body], [409, "Near the station"]);

  await call(bob, "PATCH", `/v1/notes/${note.id}`, { archived: true });
  assert.ok((await read()).archivedAt);
  await call(alice, "PATCH", `/v1/notes/${note.id}`, { archived: false, untick: true });
  const again = await read();
  assert.deepEqual([again.archivedAt, again.items.some((item) => item.done), again.body], [null, false, "Near the station"]);

  // From a list to text and back, without losing a line.
  await call(bob, "PATCH", `/v1/notes/${note.id}/items/${again.items[0].id}`, { done: true });
  await call(alice, "PATCH", `/v1/notes/${note.id}`, { as: "text" });
  const asText = await read();
  assert.deepEqual([asText.body, asText.items.length], ["Near the station\n✓ Milk\n- Bread\n- Eggs\n- Tea", 0]);
  await call(alice, "PATCH", `/v1/notes/${note.id}`, { as: "list" });
  const asList = await read();
  assert.deepEqual([asList.body, asList.items.map((item) => [item.text, item.done])], ["", [["Near the station", false], ["Milk", true], ["Bread", false], ["Eggs", false], ["Tea", false]]]);

  const { events } = (await call(bob, "GET", `/v1/rooms/${roomId}/events?after=0`)).payload;
  assert.ok(!JSON.stringify(events).includes("Milk"));
  const stranger = (await json("/v1/auth/dev", { method: "POST", body: { displayName: "Eve" } })).payload.session.accessToken;
  assert.equal((await json(`/v1/notes/${note.id}`, { method: "DELETE", token: stranger })).status, 403);
  await json("/v1/blocks", { method: "POST", token: bob.token, body: { userId: alice.id } });
  assert.equal((await call(alice, "POST", `/v1/notes/${note.id}/items`, { items: ["x"] })).status, 403);
});

test("drawings go to the archive and come back", async () => {
  const { alice, bob, roomId } = await pairUp();
  const call = async (who, method, path, body) => json(path, { method, token: who.token, body });
  const draw = (who, strokeId) => call(who, "POST", `/v1/rooms/${roomId}/canvas`, { type: "stroke.begin", strokeId, points: [[0.1, 0.1], [0.2, 0.2]] });
  const canvas = async () => (await call(bob, "GET", `/v1/rooms/${roomId}/canvas`)).payload.canvas.strokes.map((stroke) => stroke.id);
  const archive = async () => (await call(bob, "GET", `/v1/rooms/${roomId}/drawings`)).payload.drawings;
  const keep = (title) => call(alice, "POST", `/v1/rooms/${roomId}/drawings`, { title });

  assert.equal((await keep("Nothing")).status, 409);
  await draw(alice, "a1");
  await draw(bob, "b1");
  const first = (await keep("Sunday")).payload.drawing;
  assert.deepEqual(await canvas(), []);
  assert.deepEqual((await archive()).map((drawing) => drawing.title), ["Sunday"]);
  // Undo does not reach back into a drawing that was put away.
  await call(alice, "POST", `/v1/rooms/${roomId}/canvas`, { type: "undo" });
  assert.deepEqual(await canvas(), []);

  await draw(bob, "b2");
  await call(bob, "POST", `/v1/drawings/${first.id}/open`);
  assert.deepEqual(await canvas(), ["a1", "b1"]);
  assert.equal((await archive()).length, 1); // What was on the canvas is kept; the open one left the archive.

  await draw(alice, "a2");
  await call(bob, "POST", `/v1/rooms/${roomId}/canvas`, { type: "stroke.erase", strokeId: "a1" });
  assert.equal((await keep("")).payload.drawing.id, first.id);
  assert.deepEqual((await archive()).map((drawing) => drawing.title).sort(), ["", "Sunday"]);
  const stored = (await call(bob, "GET", `/v1/drawings/${first.id}`)).payload.canvas;
  assert.deepEqual(stored.strokes.map((stroke) => stroke.id), ["b1", "a2"]);

  await call(alice, "DELETE", "/v1/me");
  const left = (await call(bob, "GET", `/v1/drawings/${first.id}`)).payload.canvas;
  assert.deepEqual(left.strokes.map((stroke) => stroke.id), ["b1"]);
});

test("closing the app is noticed at once, and Focus shows as busy", async () => {
  const { alice, bob, roomId } = await pairUp();
  config.goneAfterMs = 60;
  const beat = (appState = "active") => json("/v1/presence/heartbeat", { method: "POST", token: alice.token, body: { roomId, device: "phone", page: "us", appState } });
  const alicePresence = async () => (await json(`/v1/rooms/${roomId}`, { token: bob.token })).payload.room.members.find((member) => member.id === alice.id).presence;
  const link = new AbortController();
  await fetch(`${base}/v1/rooms/${roomId}/stream?after=999999&device=phone`, { headers: { authorization: `Bearer ${alice.token}` }, signal: link.signal });
  await beat();
  assert.equal((await alicePresence()).state, "online");

  const news = json(`/v1/rooms/${roomId}/poll?after=999999`, { token: bob.token });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const closedAt = Date.now();
  link.abort(); // The app was swiped away. It says nothing itself.
  const [event] = (await news).payload.events;
  assert.deepEqual([event.type, event.payload.state !== "online"], ["presence", true]);
  assert.ok(Date.now() - closedAt < 1_000);
  config.goneAfterMs = 2_500;

  // Moving from one connection to the next is not leaving.
  await beat();
  assert.equal((await alicePresence()).state, "online");
  await json("/v1/presence/focus", { method: "PUT", token: alice.token, body: { focused: true } });
  assert.equal((await alicePresence()).focused, true);
  await json("/v1/presence/focus", { method: "PUT", token: alice.token, body: { focused: false } });
  assert.equal((await alicePresence()).focused, false);
});

test("stickers, own messages, and the circle", async () => {
  const { alice, bob, roomId } = await pairUp();
  const gif = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(30)]);
  const upload = (who, data) => fetch(`${base}/v1/rooms/${roomId}/stickers`, { method: "POST", headers: { authorization: `Bearer ${who.token}` }, body: data });
  assert.equal((await upload(alice, Buffer.from("<svg onload=alert(1)>"))).status, 400);
  const { sticker } = await (await upload(alice, gif)).json();
  assert.equal(sticker.animated, true);
  const content = await fetch(`${base}/v1/stickers/${sticker.id}`, { headers: { authorization: `Bearer ${bob.token}` } });
  assert.deepEqual([content.headers.get("content-type"), Buffer.from(await content.arrayBuffer()).equals(gif)], ["image/gif", true]);
  const eve = (await json("/v1/auth/dev", { method: "POST", body: { displayName: "Eve" } })).payload.session.accessToken;
  assert.equal((await json(`/v1/stickers/${sticker.id}`, { token: eve })).status, 403);

  const art = `sticker:${sticker.id}`;
  const say = (who, body) => json(`/v1/rooms/${roomId}/messages`, { method: "POST", token: who.token, body });
  const sent = await say(bob, { text: "Good night", art, haptic: "hug" });
  assert.deepEqual(sent.payload.event.payload, { text: "Good night", art, haptic: "hug" });
  for (const bad of [{}, { text: "x", haptic: "earthquake" }, { art: "sticker:nope" }]) assert.equal((await say(bob, bad)).status, 400);

  const circle = async (who) => (await json("/v1/circle", { token: who.token })).payload.places;
  assert.deepEqual(await circle(bob), Array(8).fill(null));
  await json("/v1/circle", { method: "PUT", token: bob.token, body: { places: [null, { text: "Good night", art, haptic: "hug" }, { art: "feeling:love", haptic: "tickle" }] } });
  assert.deepEqual((await circle(bob))[1], { text: "Good night", art, haptic: "hug" });
  assert.deepEqual(await circle(alice), Array(8).fill(null));
  await json("/v1/circle", { method: "PUT", token: bob.token, body: { places: [{ art: "🚲", tint: true }, { art, tint: "yes" }, { art: "feeling:love" }] } });
  assert.deepEqual((await circle(bob)).slice(0, 2), [{ text: "", art: "🚲", haptic: null, tint: true }, { text: "", art, haptic: null }]);
  assert.equal("tint" in (await say(bob, { art: "🚲", tint: true })).payload.event.payload, false);
  await json(`/v1/stickers/${sticker.id}`, { method: "DELETE", token: bob.token });
  const left = await circle(bob);
  assert.deepEqual([left[1], left[2].art], [null, "feeling:love"]);
});

test("the sender learns that it arrived and was seen", async () => {
  const { alice, bob, roomId } = await pairUp();
  const { event } = (await json(`/v1/rooms/${roomId}/reactions`, { method: "POST", token: alice.token, body: { kind: "kiss" } })).payload;
  const state = async () => (await json(`/v1/rooms/${roomId}/receipts`, { token: alice.token })).payload.receipts.map((item) => [item.revision, item.state]);
  const acknowledge = (who, name) => json(`/v1/rooms/${roomId}/receipts`, { method: "POST", token: who.token, body: { upTo: event.revision, state: name } });
  await acknowledge(alice, "seen"); // Nobody confirms their own.
  assert.deepEqual(await state(), []);
  const news = json(`/v1/rooms/${roomId}/poll?after=999999`, { token: alice.token });
  await new Promise((resolve) => setTimeout(resolve, 30));
  await acknowledge(bob, "arrived");
  assert.equal((await news).payload.events[0].type, "receipt");
  assert.deepEqual(await state(), [[event.revision, "arrived"]]);
  await acknowledge(bob, "seen");
  assert.deepEqual(await state(), [[event.revision, "seen"]]);

  const second = (await json(`/v1/rooms/${roomId}/reactions`, { method: "POST", token: alice.token, body: { kind: "hug" } })).payload.event;
  await json("/v1/presence/heartbeat", { method: "POST", token: bob.token, body: { availability: "hidden" } });
  await json(`/v1/rooms/${roomId}/receipts`, { method: "POST", token: bob.token, body: { upTo: second.revision, state: "seen" } });
  assert.equal((await state()).length, 1);
});

test("a care alert says who, what, and which limit", async () => {
  const { careNews } = await import("../src/care.js");
  assert.deepEqual(careNews("Maya", { kind: "heartHigh", reading: 128.4, value: 120 }), { title: "High heart rate", body: "Maya’s heart rate is 128 bpm. Your limit is 120." });
  assert.equal(careNews("Maya", { kind: "still", reading: 130, value: 120 }).body, "Maya has been still for 2 h 10 min. Your limit is 2 h.");
  const { alice, bob } = await pairUp();
  await json("/v1/devices", { method: "POST", token: bob.token, body: { token: `care-${bob.id}`, platform: "ios" } });
  await share(alice, bob, "steps");
  await json("/v1/care", { method: "PUT", token: bob.token, body: { subjectId: alice.id, kind: "steps", value: 8000, enabled: true } });
  await json("/v1/health/summary", { method: "POST", token: alice.token, body: { partnerId: bob.id, day: "2026-12-27", steps: 9100 } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const { alert } = pushes.find((push) => push.token === `care-${bob.id}`).aps;
  // The reading must not pass through Apple. The device fetches it from here.
  assert.deepEqual(alert, { title: "Care", body: "A care alert about Alice." });
});

test("pictures and words are shared with the room only, and either of the two deletes them", async () => {
  const { alice, bob, roomId } = await pairUp();
  const { alice: stranger } = await pairUp();
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 7)]);
  const upload = (who, data) => fetch(`${base}/v1/rooms/${roomId}/media?w=300&h=200&text=${encodeURIComponent("Sunset 🌅")}`, {
    method: "POST", headers: { authorization: `Bearer ${who.token}`, "content-type": "application/octet-stream" }, body: data,
  });
  const sent = await upload(alice, jpeg);
  assert.equal(sent.status, 201);
  const { item } = await sent.json();
  assert.deepEqual([item.text, item.picture, item.width, item.height], ["Sunset 🌅", true, 300, 200]);
  assert.equal((await upload(alice, Buffer.from("<script>"))).status, 400);
  assert.equal((await upload(stranger, jpeg)).status, 403);
  assert.equal((await json(`/v1/rooms/${roomId}/media`, { method: "POST", token: bob.token, body: { text: "  Lovely  " } })).status, 201);
  assert.equal((await json(`/v1/rooms/${roomId}/media`, { method: "POST", token: bob.token, body: { text: " " } })).status, 400);

  const seen = (await json(`/v1/rooms/${roomId}/media`, { token: bob.token })).payload;
  assert.deepEqual(seen.items.map((entry) => entry.text), ["Lovely", "Sunset 🌅"]);
  const picture = (who) => fetch(`${base}/v1/media/${item.id}`, { headers: { authorization: `Bearer ${who.token}` } });
  const got = await picture(bob);
  assert.equal(got.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), jpeg);
  assert.equal((await picture(stranger)).status, 403);

  assert.equal((await json(`/v1/media/${item.id}`, { method: "DELETE", token: stranger.token })).status, 403);
  assert.equal((await json(`/v1/media/${item.id}`, { method: "DELETE", token: bob.token })).status, 200);
  assert.equal((await picture(bob)).status, 404);
  const events = (await json(`/v1/rooms/${roomId}/events?after=0`, { token: bob.token })).payload.events;
  assert.ok(!JSON.stringify(events).includes("Sunset"));
});

function unpackCall(buffer) {
  const parts = [];
  for (let at = 0; at < buffer.length;) {
    const head = buffer.readUInt32BE(at);
    const about = JSON.parse(buffer.subarray(at + 4, at + 4 + head));
    const size = buffer.readUInt32BE(at + 4 + head);
    parts.push({ ...about, data: buffer.subarray(at + 8 + head, at + 8 + head + size).toString() });
    at += 8 + head + size;
  }
  return parts;
}

test("live video reaches only people in the call, asks for a full picture, and keeps the drawing", async () => {
  const { alice, bob, roomId } = await pairUp();
  const call = (who, what, body) => json(`/v1/rooms/${roomId}/call${what}`, body ? { method: "POST", token: who.token, body } : { token: who.token });
  const put = async (who, kind, data = "") => (await fetch(`${base}/v1/rooms/${roomId}/call/chunk?kind=${kind}`, { method: "POST", headers: { authorization: `Bearer ${who.token}` }, body: data }));
  const get = async (who, after, wait = 0) => {
    const response = await fetch(`${base}/v1/rooms/${roomId}/call/chunks?after=${after}&wait=${wait}`, { headers: { authorization: `Bearer ${who.token}` } });
    return response.status === 200 ? unpackCall(Buffer.from(await response.arrayBuffer())) : response.status;
  };
  assert.equal((await call(alice, "/join", { device: "a" })).status, 200);
  assert.equal((await put(alice, "video", "v1")).status, 201);
  assert.equal(await get(bob, 0), 409);
  assert.deepEqual((await call(bob, "")).payload.people.map((person) => person.userId), [alice.id]);
  await call(bob, "/join", { device: "b", camera: false });

  const first = await get(bob, 0);
  assert.deepEqual(first.map((part) => [part.kind, part.data]), [["video", "v1"]]);
  assert.equal((await (await put(alice, "video", "v2")).json()).key, true);
  assert.equal((await (await put(alice, "video", "v3")).json()).key, false);
  assert.deepEqual((await get(bob, first[0].seq)).map((part) => part.data), ["v2", "v3"]);
  assert.deepEqual(await get(alice, 1), []);

  const waiting = get(alice, 99, 3_000);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await put(bob, "draw", "line");
  // Sequence numbers go on, so a listener that is ahead of them hears nothing.
  assert.deepEqual((await get(alice, 1)).map((part) => part.data), ["line"]);
  assert.deepEqual((await get(bob, 0)).filter((part) => part.kind === "draw").map((part) => part.data), ["line"]);
  await put(alice, "clear");
  assert.deepEqual((await get(bob, 0)).filter((part) => part.kind !== "video").map((part) => part.kind), ["clear"]);
  assert.deepEqual(await waiting, []);

  // Closing the app ends it on that device.
  await json("/v1/presence/heartbeat", { method: "POST", token: alice.token, body: { roomId, appState: "inactive", device: "a" } });
  assert.deepEqual((await call(bob, "")).payload.people.map((person) => person.userId), [bob.id]);
  await call(bob, "/leave", {});
  assert.equal((await put(bob, "video", "x")).status, 409);
});

test("weight and cycle stay private until shared, and only the cycle can be kept by someone else", async () => {
  const { alice, bob } = await pairUp();
  const put = async (who, body) => (await json("/v1/body", { method: "PUT", token: who.token, body })).status;
  const seen = async (who, owner) => (await json(`/v1/body?ownerId=${owner.id}`, { token: who.token })).payload;
  assert.equal(await put(alice, { kind: "weight", day: "2026-12-20", value: 61.5 }), 200);
  assert.equal(await put(alice, { kind: "weight", day: "2026-12-20", value: 61.2 }), 200);
  assert.equal(await put(alice, { kind: "period", day: "2026-12-21", value: 1 }), 200);
  assert.equal(await put(alice, { kind: "weight", day: "2099-01-01", value: 61 }), 400);
  assert.equal(await put(alice, { kind: "weight", day: "2026-12-20", value: 2 }), 400);
  assert.deepEqual((await seen(alice, alice)).entries, [{ kind: "period", day: "2026-12-21", value: 1 }, { kind: "weight", day: "2026-12-20", value: 61.2 }].sort((a, b) => a.day.localeCompare(b.day)));
  assert.deepEqual(await seen(bob, alice), { entries: [], shared: [], canAdd: [] });

  await share(alice, bob, "cycle");
  assert.deepEqual((await seen(bob, alice)).entries.map((entry) => entry.kind), ["period"]);
  assert.equal(await put(bob, { ownerId: alice.id, kind: "period", day: "2026-12-22", value: 1 }), 403);
  await share(alice, bob, "cycleEdit");
  assert.equal(await put(bob, { ownerId: alice.id, kind: "period", day: "2026-12-22", value: 1 }), 200);
  assert.equal(await put(bob, { ownerId: alice.id, kind: "weight", day: "2026-12-22", value: 60 }), 403);
  assert.equal((await seen(alice, alice)).entries.length, 3);
  assert.equal(await put(alice, { kind: "period", day: "2026-12-22", value: null }), 200);
  assert.equal((await seen(bob, alice)).entries.length, 1);

  await share(alice, bob, "cycle", false);
  await share(alice, bob, "cycle");
  assert.deepEqual((await seen(bob, alice)).canAdd, []);
});

test("many entries can be written at once, and only by their owner", async () => {
  const { alice, bob } = await pairUp();
  const put = async (who, body) => (await json("/v1/body", { method: "PUT", token: who.token, body })).status;
  const entries = [{ kind: "weight", day: "2026-12-01", value: 60 }, { kind: "period", day: "2026-12-02", value: 1 }];
  assert.equal(await put(bob, { ownerId: alice.id, entries }), 403);
  assert.equal(await put(alice, { entries: [...entries, { kind: "weight", day: "2026-12-03", value: 1 }] }), 400);
  assert.equal(await put(alice, { entries }), 200);
  assert.equal((await json(`/v1/body?ownerId=${alice.id}`, { token: alice.token })).payload.entries.length, 2);
});

test("colors are kept for each person and can be sent, but not after a block", async () => {
  const { alice, bob, roomId } = await pairUp();
  const palette = { you: 0x7ad0ff, them: 0xffd27a, sky: 0x0e2238 };
  const mine = async (who) => (await json("/v1/palette", { token: who.token })).payload;
  assert.deepEqual(await mine(alice), { palette: null, offer: null });
  assert.equal((await json("/v1/palette", { method: "PUT", token: alice.token, body: { palette: { you: -1, them: 2, sky: 3 } } })).status, 400);
  assert.deepEqual((await json("/v1/palette", { method: "PUT", token: alice.token, body: { palette } })).payload.palette, palette);
  assert.equal((await json(`/v1/rooms/${roomId}/palette`, { method: "POST", token: alice.token, body: { palette } })).status, 201);
  const got = await mine(bob);
  assert.equal(got.palette, null);
  assert.equal(got.offer.from, alice.id);
  assert.deepEqual(got.offer.palette, palette);
  assert.equal((await mine(alice)).offer, null);
  await json("/v1/palette/offer", { method: "DELETE", token: bob.token });
  assert.equal((await mine(bob)).offer, null);
  await json(`/v1/rooms/${roomId}/palette`, { method: "POST", token: alice.token, body: { palette } });
  await json("/v1/blocks", { method: "POST", token: bob.token, body: { userId: alice.id } });
  assert.equal((await mine(bob)).offer, null);
  assert.equal((await json(`/v1/rooms/${roomId}/palette`, { method: "POST", token: alice.token, body: { palette } })).status, 403);
});
