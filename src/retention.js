import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { forgetCareEvents } from "./care.js";
import { forgetWorkouts } from "./workouts.js";
import { forgetOldLines } from "./drawings.js";
import { forgetEmptyRooms, forgetEventsOfGone, forgetLooseStickers, forgetLostFiles } from "./forget.js";

const DAY = 24 * 60 * 60 * 1000;

export const retention = {
  voiceMs: 7 * DAY,
  healthMs: 30 * DAY,
  placeMs: DAY,
  sessionGraceMs: 0,
};

export function runRetention(db, dataDir, now = Date.now()) {
  const removed = { voice: 0, health: 0, invites: 0, sessions: 0, handoffs: 0 };

  // A recorded conversation stays until one of the two deletes it.
  const voices = db.prepare("SELECT id, path FROM voice_clips WHERE created_at < ? AND kind IS NOT 'conversation'").all(now - retention.voiceMs);
  for (const clip of voices) {
    if (clip.path && existsSync(clip.path)) {
      try { unlinkSync(clip.path); } catch { /* file already gone */ }
    }
    db.prepare("DELETE FROM voice_clips WHERE id = ?").run(clip.id);
    removed.voice += 1;
  }

  // Recordings that are no longer in anyone's circle.
  const used = db.prepare("SELECT places FROM circles").all().map((row) => row.places).join();
  for (const sound of db.prepare("SELECT id FROM sounds WHERE created_at < ?").all(now - retention.voiceMs)) {
    if (used.includes(sound.id)) continue;
    try { unlinkSync(join(dataDir, "sounds", sound.id)); } catch { /* file already gone */ }
    db.prepare("DELETE FROM sounds WHERE id = ?").run(sound.id);
  }

  const health = db.prepare("DELETE FROM health_summaries WHERE updated_at < ?").run(now - retention.healthMs);
  removed.health = Number(health.changes || 0);
  db.prepare("DELETE FROM live_heart WHERE sampled_at < ?").run(now - retention.healthMs);
  db.prepare("DELETE FROM care_alerts WHERE created_at < ?").run(now - retention.healthMs);
  forgetCareEvents(db);
  forgetWorkouts(db, now);

  // Positions, and who left or came back when.
  db.prepare("DELETE FROM places WHERE at < ?").run(now - retention.placeMs);
  db.prepare("DELETE FROM events WHERE type LIKE 'near.%' AND created_at < ?").run(now - retention.placeMs);

  const invites = db.prepare("DELETE FROM invites WHERE expires_at < ? OR revoked = 1").run(now);
  removed.invites = Number(invites.changes || 0);

  const sessions = db.prepare("DELETE FROM sessions WHERE refresh_expires_at < ?").run(now - retention.sessionGraceMs);
  removed.sessions = Number(sessions.changes || 0);

  const handoffs = db.prepare("DELETE FROM watch_handoffs WHERE expires_at < ?").run(now);
  removed.handoffs = Number(handoffs.changes || 0);

  // Nobody has this subscription any more, neither the person nor a room.
  db.prepare("DELETE FROM subscriptions WHERE user_id IS NULL AND room_id IS NULL").run();

  forgetEventsOfGone(db);
  forgetOldLines(db);
  forgetEmptyRooms(db, dataDir);
  forgetLooseStickers(db, dataDir, now);
  forgetLostFiles(db, dataDir, now);
  return removed;
}
