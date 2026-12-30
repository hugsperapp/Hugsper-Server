const KEEP_MS = 5 * 60_000;
const MOST = 5_000;

/**
 * A client that got no answer sends the same request again. It gives both the same name in `x-hugsper-once` (before the rename `x-soulbeat-once`),
 * and the second one gets the answer of the first, so nothing happens twice.
 */
export function createOnce({ now = Date.now } = {}) {
  const known = new Map();

  function sweep() {
    for (const [key, entry] of known) {
      if (entry.answer && now() - entry.at < KEEP_MS && known.size <= MOST) break;
      if (entry.answer) known.delete(key);
    }
  }

  /** True when the answer was already given. Otherwise the request goes on, and its answer is kept. */
  return async function repeated(req, res) {
    const name = String(req.headers["x-hugsper-once"] || req.headers["x-soulbeat-once"] || "");
    if (req.method === "GET" || !/^[\w-]{16,64}$/.test(name)) return false;
    sweep();
    const key = `${name} ${req.method} ${req.url.split("?")[0]} ${req.headers.authorization || ""}`;
    for (let first = known.get(key); first; first = known.get(key)) {
      // The first one can still be at work, for example while its upload comes to an end.
      const answer = first.answer || await first.done;
      if (!answer) continue;
      req.resume();
      res.writeHead(answer.status, answer.headers);
      res.end(answer.payload);
      return true;
    }
    let finish;
    const entry = { at: now(), answer: null, done: new Promise((resolve) => { finish = resolve; }) };
    known.set(key, entry);
    const giveUp = () => {
      if (entry.answer || known.get(key) !== entry) return;
      known.delete(key);
      finish(null);
    };
    res.on("close", giveUp);
    res.keepAnswer = (status, headers, payload) => {
      // What went wrong here, or was only refused for now, may work the next time.
      if (status >= 500 || status === 401 || status === 429) return giveUp();
      entry.answer = { status, headers, payload };
      entry.at = now();
      finish(entry.answer);
    };
    return false;
  };
}
