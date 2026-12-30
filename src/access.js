import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

function isLoopback(address = "") {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/** True for a request that came through the tunnel, not from this computer or its network. */
export function isRemote(req) {
  return Boolean(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"]);
}

/** The caller's address. Forwarded headers count only when the tunnel or a proxy on this computer added them. */
export function clientAddress(req) {
  const socket = req.socket.remoteAddress || "unknown";
  if (!isLoopback(socket)) return socket;
  // A proxy adds the address it saw at the end. What stands before it can be made up.
  return String(req.headers["cf-connecting-ip"] || "") || String(req.headers["x-forwarded-for"] || "").split(",").at(-1).trim() || socket;
}

export function hasServerKey(req, key) {
  const given = Buffer.from(String(req.headers["x-hugsper-key"] || req.headers["x-soulbeat-key"] || ""));
  const expected = Buffer.from(key || "");
  return expected.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
}

/** Kept between starts, so devices that know it keep working. */
export function loadServerKey(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, "server-key");
  try {
    const saved = readFileSync(path, "utf8").trim();
    if (saved) return saved;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const key = randomBytes(18).toString("base64url");
  writeFileSync(path, `${key}\n`, { mode: 0o600 });
  return key;
}

/** `"openToApple": true` in `settings.json` lets people in who have only the address, if Apple says who they are. */
export function isOpenToApple(dataDir) {
  try { return JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).openToApple === true; } catch { return false; }
}

/** This computer's address on the local network. Windows calls its adapters "Ethernet" and "Wi-Fi" or "WLAN". */
export function homeAddress(port, interfaces = networkInterfaces()) {
  const names = Object.keys(interfaces).filter((name) => /^(en|eth|wl|wi-?fi)/i.test(name)).sort();
  for (const name of names) {
    const found = interfaces[name].find((item) => item.family === "IPv4" && !item.internal && !item.address.startsWith("169.254."));
    if (found) return `http://${found.address}:${port}`;
  }
  return null;
}
