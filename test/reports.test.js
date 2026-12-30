import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { ServerControl } from "../desktop/server.js";

const script = fileURLToPath(new URL("../src/index.js", import.meta.url));
const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer().once("error", reject).listen(0, () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});
const until = async (done, what) => {
  for (let i = 0; i < 150 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(done(), what);
};

test("a report is noticed and read through the tray app, and through no address", async () => {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const control = new ServerControl({ script, dataDir: mkdtempSync(join(tmpdir(), "hugsper-reports-")), command: process.execPath, env: { PORT: String(port), CLOUDFLARED: "no-such-tunnel", REPORTS_EVERY_MS: "100" } });
  control.start();
  try {
    await until(() => control.phase === "running", "running");
    const call = async (token, path, body, headers = {}) => {
      const response = await fetch(`${base}${path}`, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
      return { status: response.status, text: await response.text() };
    };
    const person = async (displayName) => JSON.parse((await call(null, "/v1/auth/dev", { displayName })).text);
    const [ann, ben] = [await person("Ann"), await person("Ben")];
    const token = ann.session.accessToken;
    const room = JSON.parse((await call(token, "/v1/rooms", {})).text).room.id;
    const invite = JSON.parse((await call(token, `/v1/rooms/${room}/invites`, {})).text).invite.code;
    await call(ben.session.accessToken, "/v1/invites/accept", { code: invite });
    assert.equal((await call(token, "/v1/reports", { userId: ben.user.id, reason: "rude <b>words</b>" })).status, 201);

    await call(token, `/v1/rooms/${room}/messages`, { text: "a private word" });
    const state = await control.ask("dashboard");
    assert.deepEqual([state.people, state.rooms, state.push.key], [2, 1, false]);
    // There is no tunnel tool here, which counts as something that went wrong.
    assert.match(state.errors.map((error) => error.text).join(), /Tunnel/);
    assert.ok(state.size > 0 && state.free > 0 && state.startedAt <= Date.now() && state.version);
    assert.equal(state.home?.ok ?? true, true);
    for (const secret of ["Ann", "Ben", "private word", ann.user.id, token]) assert.ok(!JSON.stringify(state).includes(secret), secret);

    await until(() => control.reports.unseen === 1, "noticed");
    const [report] = await control.ask("reports");
    assert.deepEqual(Object.keys(report).sort(), ["about", "at", "from", "id", "isNew", "reason"]);
    assert.deepEqual([report.from, report.about, report.reason, report.isNew], [ann.user.id, ben.user.id, "rude <b>words</b>", true]);
    await control.ask("seen", { ids: [report.id] });
    await until(() => control.reports.unseen === 0, "seen");
    assert.equal(control.reports.total, 1);

    // From this computer, from the home network, and through the tunnel, which also arrives from this computer.
    const ways = [{}, { "x-hugsper-key": "guess" }, { "x-forwarded-for": "203.0.113.5", "x-hugsper-key": new URL(control.connectLink ?? "x://y?key=none").searchParams.get("key") }, { "cf-connecting-ip": "203.0.113.5" }];
    for (const path of ["/v1/reports", "/v1/dashboard", "/dashboard", "/reports", "/v1/admin/reports", "/reports-seen.json", "/answer"]) {
      for (const headers of ways) {
        const answer = await call(token, path, undefined, headers);
        assert.ok(answer.status >= 400 && !answer.text.includes("rude"), `${path} ${answer.status}`);
      }
    }
  } finally {
    await control.stop();
  }
  assert.equal(await control.ask("reports"), null);
});
