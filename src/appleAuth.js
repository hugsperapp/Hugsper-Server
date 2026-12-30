import { createHash, createPublicKey, verify } from "node:crypto";

const apple = () => process.env.APPLE_ID_URL || "https://appleid.apple.com";
const HOUR = 60 * 60 * 1000;
let cachedKeys = [];
let cachedAt = 0;

const decodePart = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

async function appleKey(kid) {
  const known = () => cachedKeys.find((key) => key.kid === kid);
  // Apple changes its keys now and then. An unknown one is looked up, but not more than once a minute.
  const age = Date.now() - cachedAt;
  if (age > HOUR || (!known() && age > 60_000)) {
    const response = await fetch(`${apple()}/auth/keys`, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error("Apple keys unavailable");
    cachedKeys = (await response.json()).keys || [];
    cachedAt = Date.now();
  }
  return known();
}

/** `nonce` is the secret that the app made for this sign-in. The token holds its SHA-256, so an old token is worthless. */
export async function verifyAppleIdentityToken(identityToken, audiences, nonce) {
  const parts = String(identityToken || "").split(".");
  if (parts.length !== 3) throw new Error("Identity token is malformed.");
  const header = decodePart(parts[0]);
  const payload = decodePart(parts[1]);
  const jwk = await appleKey(header.kid);
  if (!jwk) throw new Error("Identity token key is unknown.");
  const key = createPublicKey({ key: jwk, format: "jwk" });
  const ok = verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
  if (!ok) throw new Error("Identity token signature is invalid.");
  if (payload.iss !== "https://appleid.apple.com") throw new Error("Identity token issuer is invalid.");
  if (!audiences.includes(payload.aud)) throw new Error("Identity token audience is invalid.");
  if (!payload.sub) throw new Error("Identity token subject is missing.");
  if (!(payload.exp * 1000 > Date.now())) throw new Error("Identity token has expired.");
  if (!nonce || payload.nonce !== createHash("sha256").update(String(nonce)).digest("hex")) throw new Error("Identity token does not belong to this sign-in.");
  return payload;
}

/**
 * Apple asks that deleting an account also ends its sign-in with Apple. That takes a token, which is fetched once at sign-in
 * with the key from `apns.js`. Without a key, or when Apple does not answer, everything else goes on.
 */
export function createAppleGrants({ db, appleKey: key }) {
  async function ask(path, client, fields) {
    const until = Math.floor(Date.now() / 1000) + 300;
    const body = new URLSearchParams({ client_id: client, client_secret: key.token({ aud: "https://appleid.apple.com", sub: client, exp: until }), ...fields });
    const answer = await fetch(`${apple()}${path}`, { method: "POST", body, signal: AbortSignal.timeout(8_000) });
    if (!answer.ok) throw new Error(`Apple answered ${answer.status}`);
    return answer.text();
  }

  async function keep(userId, client, code) {
    if (!code || !key.current()) return;
    try {
      const { refresh_token: token } = JSON.parse(await ask("/auth/token", client, { grant_type: "authorization_code", code: String(code) }));
      if (token) db.prepare("UPDATE users SET apple_grant = ? WHERE id = ?").run(db.seal(JSON.stringify({ client, token })), userId);
    } catch (error) { console.error("Apple's sign-in could not be kept:", error.message); }
  }

  async function end(userId) {
    const saved = db.prepare("SELECT apple_grant FROM users WHERE id = ?").get(userId)?.apple_grant;
    if (!saved || !key.current()) return;
    try {
      const { client, token } = JSON.parse(saved);
      await ask("/auth/revoke", client, { token, token_type_hint: "refresh_token" });
    } catch (error) { console.error("Apple's sign-in could not be ended:", error.message); }
  }

  return { keep, end };
}
