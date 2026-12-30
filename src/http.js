export function send(res, status, body, headers = {}) {
  const payload = body === undefined ? "" : JSON.stringify(body);
  const all = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers };
  res.keepAnswer?.(status, all, payload);
  res.writeHead(status, all);
  res.end(payload);
}

export function sendError(res, status, code, message) {
  send(res, status, { error: { code, message } });
}

export async function readBody(req, limit = 2_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error("Payload too large.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req) {
  const raw = (await readBody(req, 1_000_000)).toString("utf8");
  if (!raw) return {};
  return JSON.parse(raw);
}

export function bearer(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : null;
}
