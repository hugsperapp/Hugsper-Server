export function createHub() {
  const rooms = new Map();

  function listeners(roomId) {
    if (!rooms.has(roomId)) rooms.set(roomId, new Set());
    return rooms.get(roomId);
  }

  return {
    subscribe(roomId, listener) {
      listeners(roomId).add(listener);
      return () => listeners(roomId).delete(listener);
    },
    publish(roomId, event) {
      for (const listener of listeners(roomId)) listener(event);
    },
  };
}
