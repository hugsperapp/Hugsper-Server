import { careNews } from "./care.js";
import { isQuiet } from "./quiet.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The free service takes 250 messages a day from one server. The rest is for tests, and to stay clear of the limit. */
const MOST_A_DAY = 180;
const GAP_MS = 60_000;

const NEWS = {
  reaction: ["Your person sent you a feeling.", "us"],
  haptic: ["Your person sent you a touch.", "us"],
  tap: ["Your person tapped you softly.", "us"],
  attention: ["Your person would love your attention.", "us"],
  message: ["Your person sent you a message.", "us"],
  voice: ["Your person sent you a voice message.", "talk"],
  "live.joined": ["Your person is talking live.", "talk"],
  "call.joined": ["Your person is on live video.", "media"],
  "media.added": ["Your person sent something to Media.", "media"],
  "note.created": ["Your person left a note for you.", "notes"],
  "stroke.begin": ["Your person is drawing for you.", "draw"],
  "near.left": ["Your person is leaving.", "us"],
  "near.arrived": ["Your person is nearby.", "us"],
  "workout.done": ["Your person finished a workout.", "us"],
  "palette.sent": ["Your person sent you their colors.", "us"],
};

/** Without a name or a value, for everyone who has not agreed to more. */
const CARE = {
  heartHigh: "Your person’s heart rate is above your limit.",
  heartLow: "Your person’s heart rate is below your limit.",
  still: "Your person has been still for longer than your limit.",
  steps: "Your person reached the step goal.",
};
/** Since this version, the privacy text says that care alerts carry a name and the reading. */
const DETAILS_SINCE = "2026-12-28.2";

/**
 * Tells people with a closed app what happened, through the notification service that they turned on (see `alerts.js`).
 * Only for those whom Apple's push (`apns.js`) does not reach.
 *
 * The text passes through a service of someone else, so it never holds a name, words, a place, or a health value.
 * Only a care alert says who and how much, and only when the person it is about has agreed to that.
 */
export function createNews({ db, now, alerts }) {
  const last = new Map();
  let sent = [];

  function careText(subjectId, payload) {
    const subject = db.prepare("SELECT display_name, terms_version FROM users WHERE id = ?").get(subjectId);
    if (subject?.terms_version >= DETAILS_SINCE) return careNews(subject.display_name, payload).body;
    return CARE[payload.kind];
  }

  return function tellNews(userId, type, payload = {}, actorId = null) {
    const row = db.prepare("SELECT o.*, u.availability FROM sos_outside o JOIN users u ON u.id = o.user_id WHERE o.user_id = ?").get(userId);
    const what = type === "touch" ? (payload.gesture === "beat" ? ["Your person is sharing a heartbeat.", "us"] : ["Your person is touching the canvas.", "draw"]) : type === "care.alert" ? [careText(actorId, payload), "care"] : NEWS[type];
    if (!row?.everything || !what || ["quiet", "hidden"].includes(row.availability) || isQuiet(row.quiet, now())) return false;
    const urgent = type === "attention" || (type === "care.alert" && payload.kind !== "steps");
    const key = `${userId} ${type}`;
    if (type !== "care.alert" && now() - (last.get(key) ?? -Infinity) < GAP_MS) return false;
    sent = sent.filter((at) => now() - at < DAY_MS);
    if (sent.length >= MOST_A_DAY) return false;
    sent.push(now());
    last.set(key, now());
    void alerts.tell(row.topic, { text: what[0], page: what[1], urgent });
    return true;
  };
}
