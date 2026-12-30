const CANVAS_TYPES = new Set([
  "stroke.begin",
  "stroke.append",
  "stroke.end",
  "stroke.erase",
  "stamp",
  "stamp.update",
  "stamp.erase",
  "undo",
  "redo",
  "clear",
]);

function clamp(value, min, max, fallback) {
  // Number(null) is zero, which would shrink a stamp that came without a size.
  const number = value == null ? NaN : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export function isCanvasType(type) {
  return CANVAS_TYPES.has(type);
}

/** Replays events on top of `base`, a finished drawing that undo does not reach into. */
export function reduceCanvas(events, base = { strokes: [], stamps: [] }) {
  // What comes later lies on top. Drawings kept before this had no order: their stickers were above all lines.
  let order = 0;
  const layered = (item, index) => {
    const place = item.order ?? index;
    order = Math.max(order, place + 1);
    return [item.id, { ...item, order: place, hidden: false }];
  };
  const strokes = new Map(base.strokes.map((stroke, index) => layered(stroke, index)));
  const stamps = new Map(base.stamps.map((stamp, index) => layered(stamp, base.strokes.length + index)));
  const undoStack = new Map();
  const redoStack = new Map();

  const stackFor = (map, authorId) => {
    if (!map.has(authorId)) map.set(authorId, []);
    return map.get(authorId);
  };

  // Anyone in the room may erase anything. Undo brings it back, for the person who erased it.
  const erase = (kind, item, event) => {
    if (!item || item.hidden) return;
    item.hidden = true;
    // Older events had no undo for erasing. Replaying them must give the same drawing as before.
    if (!event.payload.undoable) return;
    stackFor(undoStack, event.actorId).push({ kind, id: item.id, erased: true });
    redoStack.set(event.actorId, []);
  };

  for (const event of events) {
    const payload = event.payload || {};
    const authorId = event.actorId;
    if (event.type === "stroke.begin") {
      strokes.set(payload.strokeId, {
        id: payload.strokeId,
        authorId,
        color: payload.color || "#F4C7D9",
        width: Number(payload.width || 0.02),
        points: Array.isArray(payload.points) ? payload.points : [],
        order: order++,
        hidden: false,
      });
      stackFor(undoStack, authorId).push({ kind: "stroke", id: payload.strokeId });
      redoStack.set(authorId, []);
    } else if (event.type === "stroke.append" || event.type === "stroke.end") {
      const stroke = strokes.get(payload.strokeId);
      if (stroke && Array.isArray(payload.points)) stroke.points.push(...payload.points);
    } else if (event.type === "stroke.erase") {
      erase("stroke", strokes.get(payload.strokeId), event);
    } else if (event.type === "stamp") {
      const id = payload.stampId;
      stamps.set(id, {
        id,
        authorId,
        emoji: payload.emoji || "♥",
        x: clamp(payload.x, 0, 1, 0.5),
        y: clamp(payload.y, 0, 1, 0.5),
        scale: clamp(payload.scale, 0.12, 4, 1),
        rotation: clamp(payload.rotation, -Math.PI * 4, Math.PI * 4, 0),
        stretchX: clamp(payload.stretchX, 0.3, 3, 1),
        stretchY: clamp(payload.stretchY, 0.3, 3, 1),
        order: order++,
        hidden: false,
      });
      stackFor(undoStack, authorId).push({ kind: "stamp", id });
      redoStack.set(authorId, []);
    } else if (event.type === "stamp.update") {
      const stamp = stamps.get(payload.stampId);
      if (stamp && stamp.authorId === authorId && !stamp.hidden) {
        if (payload.x != null) stamp.x = clamp(payload.x, 0, 1, stamp.x);
        if (payload.y != null) stamp.y = clamp(payload.y, 0, 1, stamp.y);
        if (payload.scale != null) stamp.scale = clamp(payload.scale, 0.12, 4, stamp.scale);
        if (payload.rotation != null) stamp.rotation = clamp(payload.rotation, -Math.PI * 4, Math.PI * 4, stamp.rotation);
        if (payload.stretchX != null) stamp.stretchX = clamp(payload.stretchX, 0.3, 3, stamp.stretchX);
        if (payload.stretchY != null) stamp.stretchY = clamp(payload.stretchY, 0.3, 3, stamp.stretchY);
      }
    } else if (event.type === "stamp.erase") {
      erase("stamp", stamps.get(payload.stampId), event);
    } else if (event.type === "undo") {
      const item = stackFor(undoStack, authorId).pop();
      if (!item) continue;
      if (item.kind === "stroke" && strokes.get(item.id)) strokes.get(item.id).hidden = !item.erased;
      if (item.kind === "stamp" && stamps.get(item.id)) stamps.get(item.id).hidden = !item.erased;
      stackFor(redoStack, authorId).push(item);
    } else if (event.type === "redo") {
      const item = stackFor(redoStack, authorId).pop();
      if (!item) continue;
      if (item.kind === "stroke" && strokes.get(item.id)) strokes.get(item.id).hidden = Boolean(item.erased);
      if (item.kind === "stamp" && stamps.get(item.id)) stamps.get(item.id).hidden = Boolean(item.erased);
      stackFor(undoStack, authorId).push(item);
    } else if (event.type === "clear") {
      for (const stroke of strokes.values()) stroke.hidden = true;
      for (const stamp of stamps.values()) stamp.hidden = true;
    }
  }

  return {
    strokes: [...strokes.values()].filter((stroke) => !stroke.hidden).map(({ hidden, ...stroke }) => stroke),
    stamps: [...stamps.values()].filter((stamp) => !stamp.hidden).map(({ hidden, ...stamp }) => stamp),
  };
}
