import { spawn } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { get } from "node:https";
import { join } from "node:path";
import { isService } from "./names.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The tunnel of the owner, from `settings.json`: { "tunnelUrl": "https://…", "tunnelToken": "…" }. Null when it is not set up. */
export function ownTunnel(dataDir) {
  try {
    const { tunnelUrl, tunnelToken } = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    const url = new URL(tunnelUrl);
    return url.protocol === "https:" && typeof tunnelToken === "string" && tunnelToken ? { url: url.origin, token: tunnelToken.trim() } : null;
  } catch {
    return null;
  }
}

/**
 * Keeps a free Cloudflare quick tunnel open. The address is new after each start.
 * Quick tunnels hold back server-sent events, so away clients use long poll.
 *
 * With `own` ({ url, token }), it opens a tunnel from the owner's Cloudflare account instead, whose address always stays the same.
 */
export function openTunnel({ port, own = null, command = process.env.CLOUDFLARED || "cloudflared", onChange, isReady = nameIsPublic }) {
  let child = null;
  let closed = false;
  let failures = 0;

  function start() {
    if (closed) return;
    let log = "";
    let url = own?.url ?? null;
    let live = false;
    onChange({ state: "connecting", url: null });
    // The token goes through the environment, because everyone on this computer can read a program's arguments.
    const current = own
      ? spawn(command, ["tunnel", "--no-autoupdate", "run"], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, TUNNEL_TOKEN: own.token } })
      : spawn(command, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], { stdio: ["ignore", "ignore", "pipe"] });
    child = current;
    let ended = false;
    const finish = (message) => {
      if (ended) return;
      ended = true;
      if (closed) return;
      failures += 1;
      onChange({ state: "failed", url: null, message });
      setTimeout(start, Math.min(60_000, 2_000 * 2 ** failures)).unref?.();
    };
    current.on("error", (error) => finish(error.code === "ENOENT" ? "cloudflared is not installed." : error.message));
    current.on("exit", () => finish("The tunnel closed. Trying again."));
    current.stderr.on("data", async (part) => {
      if (live) return;
      log = (log + part).slice(-20_000);
      url ||= /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(log)?.[0];
      if (!url || !log.includes("Registered tunnel connection")) return;
      live = true;
      // A device that asks too early remembers the miss, so share the address only once it works.
      const ready = await isReady(url, () => closed || ended);
      if (closed || ended) return;
      if (!ready) return void current.kill();
      failures = 0;
      onChange({ state: "ready", url });
    });
  }

  start();
  return {
    close() {
      closed = true;
      child?.kill();
    },
  };
}

/**
 * Opens the way in from outside. The owner's tunnel is best, because its address stays. While that one does not lead here yet,
 * a quick tunnel serves instead. It stays open after the change, so that phones that are away can still learn the new address.
 */
export function keepReachable({ port, own, onChange, open = openTunnel, answers = leadsHere, patience = 20_000 }) {
  let fixed = false, quick = null, timer = null;
  const openQuick = () => { if (!fixed && !quick) quick = open({ port, onChange: (change) => { if (!fixed) onChange(change); } }); };
  if (!own) {
    openQuick();
    return { close: () => quick.close() };
  }
  const main = open({
    port, own,
    isReady: async (url, isOver) => {
      while (!isOver()) {
        if (await answers(url)) return true;
        await wait(5_000);
      }
      return false;
    },
    onChange: (change) => {
      if (change.state === "ready") fixed = true;
      // The address stays right even while the tunnel reconnects.
      if (fixed) onChange({ ...change, url: own.url });
      if (change.state === "failed") openQuick();
    },
  });
  timer = setTimeout(openQuick, patience);
  return { close() { clearTimeout(timer); main.close(); quick?.close(); } };
}

/** Whether this address leads to a server of this kind. It asks a public name server, because this computer remembers old misses. */
async function leadsHere(url) {
  try {
    const { hostname } = new URL(url), resolver = new Resolver({ timeout: 4_000, tries: 1 });
    resolver.setServers(["1.1.1.1", "8.8.8.8"]);
    const [address] = await resolver.resolve4(hostname);
    return await new Promise((resolve) => {
      const request = get({ host: address, servername: hostname, path: "/health", headers: { host: hostname }, timeout: 6_000 }, (response) => {
        let text = "";
        response.on("data", (part) => { text += part; });
        response.on("end", () => { try { resolve(isService(JSON.parse(text).service)); } catch { resolve(false); } });
      });
      request.on("timeout", () => request.destroy());
      request.on("error", () => resolve(false));
    });
  } catch {
    return false;
  }
}

async function nameIsPublic(url) {
  const resolver = new Resolver();
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      if ((await resolver.resolve4(new URL(url).hostname)).length) return true;
    } catch {
      // Not known yet.
    }
    await wait(1_000);
  }
  return false;
}
