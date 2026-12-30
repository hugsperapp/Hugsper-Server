import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { setting } from "./names.js";
import { startServer } from "./app.js";
import { createBackups } from "./backup.js";
import { answerQuestions } from "./control.js";
import { keepErrors, readDashboard } from "./dashboard.js";
import { countReports, listReports, markSeen } from "./reports.js";
import { keepReachable, ownTunnel } from "./tunnel.js";

// The tray app reads these lines to show its status.
const managed = setting("MANAGED") === "1";
const report = (status) => { if (managed) console.log(`@status ${JSON.stringify(status)}`); };
let tunnel = null;
const errors = keepErrors();
const startedAt = Date.now();

/** For `npm run link`, which shows how to connect a phone. */
function noteAddress(url) {
  try { writeFileSync(join(config.dataDir, "public-address"), url ?? "", { mode: 0o600 }); } catch { /* only a help */ }
}

let told = "";
/** Tells the tray app, or without one the output, that something is waiting to be read. */
function tellReports(db) {
  const reports = countReports(db, config.dataDir);
  if (JSON.stringify(reports) === told) return;
  told = JSON.stringify(reports);
  report({ reports });
  if (!managed && reports.unseen) console.log(`${reports.unseen} new report(s). Read them with: node src/reports.js`);
}
function watchReports(db) {
  tellReports(db);
  setInterval(() => tellReports(db), Number(process.env.REPORTS_EVERY_MS) || 15_000).unref();
}

function stop(code = 0) {
  tunnel?.close();
  process.exit(code);
}

startServer({
  onListening(reach, { db, status }) {
    watchReports(db);
    if (managed) answerQuestions(process.stdin, (line) => console.log(line), {
      dashboard: () => readDashboard({ db, dataDir: config.dataDir, reach, status, errors, startedAt }),
      reports: () => listReports(db, config.dataDir),
      seen: ({ ids }) => { markSeen(config.dataDir, ids); tellReports(db); return true; },
    });
    createBackups({ db, dataDir: config.dataDir, onChange: ({ success = null, error = null }) => report({ backup: { success, error } }) }).start();
    let home = reach.home();
    report({ server: "running", home, key: reach.key });
    // The computer may join another network while this runs.
    setInterval(() => {
      if (reach.home() === home) return;
      home = reach.home();
      report({ server: "running", home, key: reach.key });
    }, 15_000).unref();
    noteAddress(reach.away);
    if (config.publicUrl) return report({ tunnel: "ready", away: config.publicUrl });
    if (process.env.TUNNEL !== "1") return;
    tunnel = keepReachable({
      port: config.port,
      own: ownTunnel(config.dataDir),
      onChange({ state, url, message }) {
        if (state === "failed" && message) console.error("Tunnel:", message);
        reach.away = url;
        noteAddress(url);
        report({ tunnel: state, away: url, message });
        if (!managed) console.log(`Tunnel ${state}${url ? `: ${url}` : ""}${message ? ` (${message})` : ""}`);
      },
    });
  },
  onError(error) {
    const message = error.code === "EADDRINUSE" ? `Port ${config.port} is already in use. Is another Hugsper server running?` : error.message;
    report({ server: "failed", message });
    console.error(message);
    stop(1);
  },
});

process.on("SIGTERM", () => stop());
process.on("SIGINT", () => stop());
if (managed) {
  // The app holds this pipe open. If the app goes away, even in a crash, so do we.
  process.stdin.resume();
  process.stdin.on("end", () => stop());
  process.stdin.on("error", () => stop());
}
