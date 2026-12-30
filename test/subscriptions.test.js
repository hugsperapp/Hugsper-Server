import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { runRetention } from "../src/retention.js";
import { APPLE_ROOTS, readSigned } from "../src/storeSignature.js";
import { createStore } from "./fakeStore.js";

const DAY = 24 * 60 * 60 * 1000;
const store = createStore(), open = [];
const read = (signed, options) => readSigned(signed, { ...options, roots: store.roots });
after(() => { for (const server of open) { server.closeAllConnections(); server.close(); } });

async function start(subscriptions = { needed: true, read }) {
  const dataDir = mkdtempSync(join(tmpdir(), "hugsper-sold-"));
  const { server, db } = createApp({ dataDir, reach: { key: "k" }, subscriptions });
  open.push(server);
  const base = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
  const call = async (who, method, path, body) => {
    const response = await fetch(`${base}${path}`, { method, body: body && JSON.stringify(body), headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who.token}` } : {}) } });
    return { status: response.status, ...(await response.json()) };
  };
  const person = async (displayName) => {
    const { user, session } = await call(null, "POST", "/v1/auth/dev", { displayName });
    return { id: user.id, token: session.accessToken };
  };
  const buy = (who, changes = {}, renewal) => call(who, "POST", "/v1/subscription", { transaction: store.signed(store.purchase({ appAccountToken: who.id, ...changes })), renewal: renewal && store.signed(store.renewal(renewal)) });
  const tell = (type, bought, renewed) => call(null, "POST", "/v1/store/notifications", { signedPayload: store.notification(type, bought, renewed) });
  const room = async (who) => (await call(who, "POST", "/v1/rooms", {})).room?.id;
  const joinRoom = async (host, guest, id) => {
    const { invite } = await call(host, "POST", `/v1/rooms/${id}/invites`, {});
    return call(guest, "POST", "/v1/invites/accept", { code: invite.code });
  };
  const status = (who) => call(who, "GET", "/v1/subscription");
  return { call, person, buy, tell, room, join: joinRoom, status, db, dataDir };
}
const heart = (app, who, room) => app.call(who, "POST", `/v1/rooms/${room}/reactions`, { kind: "heart" });

test("a server of one's own asks for no subscription and takes none", async () => {
  const app = await start({}), ann = await app.person("Ann"), room = await app.room(ann);
  assert.equal((await heart(app, ann, room)).status, 201);
  assert.deepEqual(await app.status(ann), { status: 200, needed: false });
  assert.equal((await app.buy(ann)).error.code, "subscriptions_off");
  assert.equal((await app.tell("SUBSCRIBED", store.purchase())).status, 401);
  assert.equal(app.db.prepare("SELECT count(*) AS count FROM subscriptions").get().count, 0);
});

test("one pays, and the partner comes in free", async () => {
  const app = await start(), ann = await app.person("Ann"), ben = await app.person("Ben");
  assert.deepEqual(await app.status(ann), { status: 200, needed: true, active: false, state: "none" });
  const refused = await app.call(ann, "POST", "/v1/rooms", {});
  assert.deepEqual([refused.status, refused.error.code], [402, "subscription_required"]);
  const bought = await app.buy(ann);
  assert.deepEqual([bought.status, bought.active, bought.state, bought.mine, bought.roomId], [200, true, "active", true, null]);
  const room = await app.room(ann);
  assert.equal((await app.status(ann)).roomId, room);
  assert.equal((await app.join(ann, ben, room)).status, 200);
  assert.equal((await heart(app, ben, room)).status, 201);
  const his = await app.status(ben);
  assert.deepEqual([his.active, his.mine, his.roomId], [true, false, room]);
  // Someone else has nothing of it, and one subscription is not enough for a second pair.
  assert.equal((await app.status(await app.person("Cleo"))).state, "none");
  assert.equal((await app.call(ann, "POST", "/v1/rooms", {})).status, 402);
  assert.equal((await app.call(ben, "POST", "/v1/rooms", {})).status, 402);
});

test("after the end, people can read, export, and leave, but add nothing", async () => {
  const app = await start(), ann = await app.person("Ann"), ben = await app.person("Ben");
  await app.buy(ann);
  const room = await app.room(ann);
  await app.join(ann, ben, room);
  const { note } = await app.call(ann, "POST", `/v1/rooms/${room}/notes`, { title: "Milk" });
  app.db.prepare("UPDATE subscriptions SET ends_at = ?").run(Date.now() - DAY);
  const now = await app.status(ben);
  assert.deepEqual([now.active, now.state, now.readableUntil - now.until], [false, "expired", 30 * DAY]);
  assert.equal((await heart(app, ben, room)).status, 402);
  assert.equal((await app.call(ben, "PATCH", `/v1/notes/${note.id}`, { title: "Bread" })).status, 402);
  for (const path of [`/v1/rooms/${room}/notes`, `/v1/rooms/${room}/thread`, "/v1/me/export", "/v1/rooms"]) assert.equal((await app.call(ben, "GET", path)).status, 200, path);
  assert.equal((await app.call(ben, "POST", "/v1/blocks", { userId: ann.id })).status, 200);
  assert.equal((await app.call(ben, "DELETE", `/v1/blocks/${ann.id}`)).status, 200);
  assert.equal((await app.call(ben, "POST", "/v1/presence/heartbeat", { roomId: room })).status, 200);
  assert.equal((await app.call(ben, "DELETE", `/v1/notes/${note.id}`)).status, 200);
  // The partner can take over.
  assert.equal((await app.buy(ben, { originalTransactionId: "2000" })).mine, true);
  assert.equal((await heart(app, ann, room)).status, 201);
  assert.equal((await app.call(ann, "POST", `/v1/rooms/${room}/leave`, {})).status, 200);
});

test("in the grace period everything goes on", async () => {
  const app = await start(), ann = await app.person("Ann");
  const late = store.purchase({ appAccountToken: ann.id, purchaseDate: Date.now() - 31 * DAY, expiresDate: Date.now() - DAY });
  const bought = await app.buy(ann, late, { gracePeriodExpiresDate: Date.now() + 5 * DAY });
  assert.deepEqual([bought.active, bought.state, bought.renews], [true, "grace", true]);
  const room = await app.room(ann);
  assert.equal((await heart(app, ann, room)).status, 201);
  await app.tell("GRACE_PERIOD_EXPIRED", late, store.renewal({ autoRenewStatus: 0, signedDate: Date.now() + 10 }));
  const ended = await app.status(ann);
  assert.deepEqual([ended.active, ended.state, ended.renews], [false, "expired", false]);
});

test("notifications renew, cancel, and refund, in whatever order they come", async () => {
  const app = await start(), ann = await app.person("Ann");
  const first = store.purchase({ appAccountToken: ann.id, purchaseDate: Date.now() - 30 * DAY, expiresDate: Date.now() - 1_000, signedDate: Date.now() - 30 * DAY });
  // Known by the account in the purchase, even before the app has said anything.
  assert.equal((await app.tell("SUBSCRIBED", first, store.renewal())).status, 200);
  assert.equal((await app.status(ann)).state, "expired");
  const second = { ...first, transactionId: "1001", purchaseDate: Date.now() - 1_000, expiresDate: Date.now() + 30 * DAY, signedDate: Date.now() };
  await app.tell("DID_RENEW", second);
  assert.equal((await app.status(ann)).active, true);
  // The first month arrives once more, late, and is then refunded. Both say nothing about the second.
  await app.tell("SUBSCRIBED", { ...first, signedDate: Date.now() + 5 });
  await app.tell("REFUND", { ...first, revocationDate: Date.now(), signedDate: Date.now() + 6 });
  assert.equal((await app.status(ann)).active, true);
  await app.tell("DID_CHANGE_RENEWAL_STATUS", second, store.renewal({ autoRenewStatus: 0, signedDate: Date.now() + 1_000 }));
  const cancelled = await app.status(ann);
  assert.deepEqual([cancelled.active, cancelled.renews], [true, false]);
  await app.tell("REFUND", { ...second, revocationDate: Date.now(), signedDate: Date.now() + 2_000 });
  assert.equal((await app.status(ann)).state, "refunded");
  // The app still holds the purchase from before the refund.
  assert.equal((await app.call(ann, "POST", "/v1/subscription", { transaction: store.signed(second) })).state, "refunded");
  await app.tell("REFUND_REVERSED", { ...second, signedDate: Date.now() + 3_000 });
  assert.equal((await app.status(ann)).active, true);
  // A test notification and a tip change nothing and are not asked for again.
  assert.equal((await app.tell("TEST")).status, 200);
  assert.equal((await app.tell("ONE_TIME_CHARGE", store.purchase({ productId: "app.hugsper.tip.small" }))).status, 200);
  assert.equal(app.db.prepare("SELECT count(*) AS count FROM subscriptions").get().count, 1);
});

test("nobody can use the purchase of someone else", async () => {
  const app = await start(), ann = await app.person("Ann"), eve = await app.person("Eve");
  const transaction = store.signed(store.purchase({ appAccountToken: ann.id.toUpperCase() }));
  assert.equal((await app.call(eve, "POST", "/v1/subscription", { transaction })).error.code, "purchase_in_use");
  assert.equal((await app.call(ann, "POST", "/v1/subscription", { transaction })).active, true);
  // One without an account belongs to whoever shows it first.
  const loose = store.signed(store.purchase({ originalTransactionId: "3000" }));
  assert.equal((await app.call(eve, "POST", "/v1/subscription", { transaction: loose })).active, true);
  assert.equal((await app.call(ann, "POST", "/v1/subscription", { transaction: loose })).status, 409);
});

test("test purchases count only where a setting allows it", async () => {
  const real = await start(), ann = await real.person("Ann");
  assert.equal((await real.buy(ann, { environment: "Sandbox" })).error.code, "test_purchase");
  assert.equal((await real.tell("SUBSCRIBED", store.purchase({ environment: "Sandbox", appAccountToken: ann.id }))).status, 200);
  assert.equal((await real.status(ann)).state, "none");
  assert.equal((await real.buy(ann, { environment: "Xcode" })).status, 403);
  const trial = await start({ needed: true, sandbox: true, read }), ben = await trial.person("Ben");
  assert.equal((await trial.buy(ben, { environment: "Sandbox" })).active, true);
});

test("only what Apple signed for this app counts", async () => {
  const app = await start(), ann = await app.person("Ann");
  const refused = async (transaction) => {
    const answer = await app.call(ann, "POST", "/v1/subscription", { transaction });
    assert.deepEqual([answer.status, answer.error?.code], [400, "invalid_purchase"]);
  };
  const good = store.signed(store.purchase()), [head, body, signature] = good.split(".");
  const changed = Buffer.from(JSON.stringify(store.purchase({ expiresDate: Date.now() + 9_000 * DAY }))).toString("base64url");
  await refused(undefined);
  await refused("a.b.c");
  await refused(`${head}.${changed}.${signature}`);
  await refused(`${head}.${body}.`);
  const forger = createStore();
  await refused(forger.signed(store.purchase()));
  // The real root is only added to a chain that does not lead there.
  await refused(forger.signed(store.purchase(), { header: { x5c: [...forger.chain.slice(0, 2), store.chain[2]].map((one) => one.toString("base64")) } }));
  await refused(store.signed(store.purchase(), { header: { alg: "none" } }));
  await refused(store.signed(store.purchase(), { header: { x5c: [store.chain[0].toString("base64")] } }));
  await refused(store.signed(store.purchase({ bundleId: "com.example.other" })));
  await refused(store.signed(store.purchase({ productId: "app.hugsper.tip.small" })));
  await refused(store.signed(store.purchase({ signedDate: Date.now() + 3 * DAY })));
  await refused(store.signed(store.purchase({ signedDate: Date.now() - 800 * DAY })));
  assert.equal((await app.call(null, "POST", "/v1/store/notifications", { signedPayload: forger.notification("DID_RENEW", store.purchase()) })).status, 400);
  assert.equal((await app.call(null, "POST", "/v1/store/notifications", {})).status, 400);
  assert.equal((await app.status(ann)).state, "none");
  assert.ok(read(good));
  // Certificates of Apple that are for something else.
  for (const options of [{ leafMark: "1.2.840.113635.100.6.1.1" }, { middleMark: null }, { middleCa: false }]) {
    const other = createStore(options);
    assert.throws(() => readSigned(other.signed(other.purchase()), { roots: other.roots }), /for purchases|belong together/);
  }
  assert.throws(() => readSigned(good), /do not lead to Apple/);
  assert.equal(APPLE_ROOTS.length, 1);
});

test("whoever deletes the account keeps nothing, and the other one has it until the end", async () => {
  const app = await start(), ann = await app.person("Ann"), ben = await app.person("Ben");
  await app.buy(ann);
  const room = await app.room(ann);
  await app.join(ann, ben, room);
  const saved = (await app.call(ann, "GET", "/v1/me/export")).subscriptions;
  assert.deepEqual([saved.length, saved[0].product], [1, "app.hugsper.hosting.month"]);
  assert.equal((await app.call(ann, "DELETE", "/v1/me")).status, 200);
  assert.equal((await heart(app, ben, room)).status, 201);
  // The same person comes back with a new account and restores the purchase.
  const again = await app.person("Ann");
  assert.equal((await app.buy(again, { appAccountToken: ann.id })).mine, true);
  assert.equal((await heart(app, ben, room)).status, 402);
  await app.call(again, "DELETE", "/v1/me");
  runRetention(app.db, app.dataDir);
  assert.equal(app.db.prepare("SELECT count(*) AS count FROM subscriptions").get().count, 0);
});

test("a subscription goes along to a new room when its room has only one person", async () => {
  const app = await start(), ann = await app.person("Ann"), ben = await app.person("Ben");
  await app.buy(ann);
  const first = await app.room(ann);
  await app.join(ann, ben, first);
  await app.call(ben, "POST", `/v1/rooms/${first}/leave`, {});
  const second = await app.room(ann);
  assert.ok(second);
  assert.equal((await app.status(ann)).roomId, second);
  assert.equal((await heart(app, ann, second)).status, 201);
  assert.equal((await heart(app, ann, first)).status, 402);
});
