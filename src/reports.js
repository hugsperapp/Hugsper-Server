import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "./config.js";
import { openDatabase } from "./db.js";

/**
 * What people reported, for whoever runs the server. It is read on this computer only: in the window of the tray app, which
 * gets it from the server through the pipe between them, or with `node src/reports.js`. No address of the server hands it out.
 */
const SEEN = "reports-seen.json";

function seenIds(dataDir) {
  try { return new Set(JSON.parse(readFileSync(join(dataDir, SEEN), "utf8"))); } catch { return new Set(); }
}

/** Newest first. Only what the report itself holds. */
export function listReports(db, dataDir) {
  const seen = seenIds(dataDir);
  return db.prepare("SELECT id, reporter_id, target_id, reason, created_at FROM reports ORDER BY created_at DESC, rowid DESC").all()
    .map((row) => ({ id: row.id, at: row.created_at, from: row.reporter_id, about: row.target_id, reason: row.reason, isNew: !seen.has(row.id) }));
}

export function countReports(db, dataDir) {
  const reports = listReports(db, dataDir);
  return { total: reports.length, unseen: reports.filter((report) => report.isNew).length };
}

export function markSeen(dataDir, ids) {
  writeFileSync(join(dataDir, SEEN), JSON.stringify([...new Set([...seenIds(dataDir), ...ids])]), { mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reports = listReports(openDatabase(config.dataDir), config.dataDir);
  if (!reports.length) console.log("Nobody has reported anything.");
  for (const report of reports) console.log(`${report.isNew ? "NEW  " : ""}${new Date(report.at).toLocaleString()}\n  from account ${report.from}\n  about account ${report.about}\n  ${report.reason}\n`);
  markSeen(config.dataDir, reports.map((report) => report.id));
}
