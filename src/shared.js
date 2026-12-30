import { stat } from "node:fs/promises";
import { join } from "node:path";
import { shownClip } from "./features.js";
import { send, sendError } from "./http.js";
import { shownMedia } from "./media.js";
import { unblocked } from "./thread.js";

const KINDS = ["photos", "videos", "voice"];
/** Files that are asked for their size at the same time. */
const AT_ONCE = 32;

/** All pictures, videos, and voice messages of a room by kind, with the space each takes on this server's disk. */
export function createShared({ db, dataDir, requireMember }) {
  /** For each room, the size of everything whose files were found. Files never change once their row is there. */
  const known = new Map();

  /** The bytes of these files together. Null when the first one, which holds the content, is not there. The others may be missing. */
  async function measure([content, ...others]) {
    const size = (path) => stat(path).then((file) => file.size, () => null);
    const first = await size(content);
    if (first === null) return null;
    let sum = first;
    for (const path of others) sum += (await size(path)) ?? 0;
    return sum;
  }

  /** Everything with files that this person may see, with its size, in no order. */
  async function entries(roomId, viewerId) {
    const values = { room: roomId, viewer: viewerId };
    // Only what is needed to sort: opening the words and marks of everything would be slow.
    const items = [
      ...db.prepare(`SELECT id, created_at AS at, type = 'video/mp4' AS video, voice_ms IS NOT NULL AS spoken, length(marks) AS marks FROM media WHERE room_id = :room AND type IS NOT NULL AND ${unblocked("author_id")}`)
        .all(values).map((row) => ({ ...row, kind: row.video ? "videos" : "photos" })),
      ...db.prepare(`SELECT id, created_at AS at, path FROM voice_clips WHERE room_id = :room AND ${unblocked("author_id")}`).all(values).map((row) => ({ ...row, kind: "voice" })),
    ];
    const before = known.get(roomId);
    const fresh = items.filter((item) => (item.bytes = before?.get(item.id) ?? null) === null);
    for (let at = 0; at < fresh.length; at += AT_ONCE) {
      await Promise.all(fresh.slice(at, at + AT_ONCE).map(async (item) => {
        const path = join(dataDir, "media", item.id);
        const bytes = await measure(item.kind === "voice" ? [item.path] : [path, ...(item.video ? [`${path}.poster`] : []), ...(item.spoken ? [`${path}.voice`] : [])]);
        // The marks are in the database.
        if (bytes !== null) item.bytes = bytes + (item.marks ?? 0);
      }));
    }
    // Only what is still there, so that this does not grow. What someone else may not see is measured again for them.
    known.set(roomId, new Map(items.filter((item) => item.bytes !== null).map((item) => [item.id, item.bytes])));
    return items;
  }

  /** Null when there is something, but nothing of it could be measured. */
  const sum = (items) => {
    const sizes = items.map((item) => item.bytes).filter((bytes) => bytes !== null);
    return items.length && !sizes.length ? null : sizes.reduce((all, bytes) => all + bytes, 0);
  };

  function show(item) {
    const row = item.kind === "voice"
      ? db.prepare("SELECT voice_clips.*, users.display_name FROM voice_clips JOIN users ON users.id = author_id WHERE voice_clips.id = ?").get(item.id)
      : db.prepare("SELECT * FROM media WHERE id = ?").get(item.id);
    // Deleted while the files were measured.
    if (!row) return [];
    return [{ createdAt: item.at, bytes: item.bytes, ...(item.kind === "voice" ? { kind: "voice", voice: shownClip(row) } : { kind: "media", media: shownMedia(row) }) }];
  }

  return async function handle({ res, method, path, url, user }) {
    const match = path.match(/^\/v1\/rooms\/([^/]+)\/shared$/);
    if (!match || method !== "GET") return false;
    const roomId = match[1];
    if (!requireMember(res, roomId, user.id)) return true;
    const kind = url.searchParams.get("kind"), sort = url.searchParams.get("sort") ?? "newest", before = url.searchParams.get("before");
    if (!KINDS.includes(kind) || !["newest", "largest"].includes(sort)) {
      sendError(res, 400, "invalid_kind", "Choose photos, videos, or voice, and newest or largest.");
      return true;
    }
    const cursor = before?.match(/^(-?\d{1,15}):(\d{1,15}):([0-9A-Za-z-]{1,64})$/);
    if (before !== null && !cursor) {
      sendError(res, 400, "invalid_cursor", "Load the list from the start.");
      return true;
    }
    const limit = Math.min(200, Math.max(1, Math.floor(Number(url.searchParams.get("limit")) || 60)));
    const all = await entries(roomId, user.id);
    // Someone may have left the room meanwhile.
    if (!requireMember(res, roomId, user.id)) return true;
    // What has no size comes last. The rest of the order tells apart two of the same size, and two of the same moment.
    const rank = (item) => (sort === "largest" ? item.bytes ?? -1 : 0);
    const compare = (a, b) => rank(b) - rank(a) || b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    const mine = all.filter((item) => item.kind === kind).sort(compare);
    const last = cursor && { bytes: Number(cursor[1]), at: Number(cursor[2]), id: cursor[3] };
    const rest = last ? mine.filter((item) => compare(last, item) < 0) : mine;
    const page = rest.slice(0, limit), end = page.at(-1);
    send(res, 200, {
      items: page.flatMap(show), next: rest.length > limit ? `${rank(end)}:${end.at}:${end.id}` : null,
      count: mine.length, bytes: sum(mine), unmeasured: mine.filter((item) => item.bytes === null).length, allBytes: sum(all),
    });
    return true;
  };
}
