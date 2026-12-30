import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { setting } from "../src/names.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
let server, base, dataDir;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "hugsper-names-"));
  ({ server } = createApp({ dataDir, reach: { key: "k" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function call(path, { method = "GET", token, body, raw, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, { method, body: raw ?? (body && JSON.stringify(body)), headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  return { status: response.status, headers: response.headers, ...(await response.json().catch(() => ({}))) };
}
const person = async () => (await call("/v1/auth/dev", { method: "POST", body: { displayName: "Ann" } })).session.accessToken;
const outside = { "x-forwarded-for": "203.0.113.9" };

test("both names of the key let a request in from outside", async () => {
  const signIn = (headers) => call("/v1/auth/dev", { method: "POST", body: {}, headers: { ...outside, ...headers } });
  assert.equal((await signIn({})).status, 403);
  assert.equal((await signIn({ "x-hugsper-key": "no" })).status, 403);
  for (const name of ["x-hugsper-key", "x-soulbeat-key"]) assert.equal((await signIn({ [name]: "k" })).status, 201);
  const allowed = (await fetch(`${base}/v1/me`, { method: "OPTIONS" })).headers.get("access-control-allow-headers");
  for (const name of ["x-hugsper-key", "x-hugsper-once", "x-soulbeat-key", "x-soulbeat-once"]) assert.ok(allowed.includes(name));
});

test("both names mark a repeated request and a sealed parcel", async () => {
  const token = await person();
  const { room } = await call("/v1/rooms", { method: "POST", token, body: {} });
  for (const [name, once] of [["x-hugsper-once", "6f1d2c3b-0000-4000-8000-00000000000a"], ["x-soulbeat-once", "6f1d2c3b-0000-4000-8000-00000000000b"]]) {
    const say = () => call(`/v1/rooms/${room.id}/messages`, { method: "POST", token, body: { text: "once" }, headers: { [name]: once } });
    assert.equal((await say()).event.revision, (await say()).event.revision);
  }
  for (const type of ["application/x-hugsper-parcel", "application/x-soulbeat-parcel"]) {
    const about = Buffer.from(JSON.stringify({ text: "a picture", width: 1, height: 1 })), size = Buffer.alloc(4);
    size.writeUInt32BE(about.length);
    const sent = await call(`/v1/rooms/${room.id}/media`, { method: "POST", token, raw: Buffer.concat([size, about, PNG]), headers: { "content-type": type } });
    assert.equal(sent.status, 201, type);
  }
});

test("old links and the old health answer stay until the owner says that every device has the new app", async () => {
  const token = await person();
  const { room } = await call("/v1/rooms", { method: "POST", token, body: {} });
  const shown = async () => [(await call("/health")).service, (await call(`/v1/rooms/${room.id}/invites`, { method: "POST", token, body: {} })).invite.url.split(":")[0]];
  assert.deepEqual(await shown(), ["soulbeat", "soulbeat"]);
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ newNames: true }));
  assert.deepEqual(await shown(), ["hugsper", "hugsper"]);
});

test("environment names from before the rename still work, and the new one counts first", () => {
  assert.equal(setting("DATA_KEY", { SOULBEAT_DATA_KEY: "a" }), "a");
  assert.equal(setting("DATA_KEY", { SOULBEAT_DATA_KEY: "a", HUGSPER_DATA_KEY: "b" }), "b");
});
