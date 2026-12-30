import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import { appName } from "../src/names.js";

const windows = process.platform === "win32";
/** Apps that are opened from a menu do not know the folders that a terminal knows. */
const extraFolders = windows
  ? [join(process.env["ProgramFiles(x86)"] || "", "cloudflared"), join(process.env.ProgramFiles || "", "cloudflared"), join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links")]
  : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/snap/bin", join(process.env.HOME || "", ".local", "bin")];

export function findTool(name, folders = [...extraFolders, ...(process.env.PATH || "").split(delimiter)]) {
  const file = windows ? `${name}.exe` : name;
  return folders.filter(Boolean).map((folder) => join(folder, file)).find((path) => existsSync(path)) ?? null;
}

/**
 * Runs the server as a process of its own and follows the `@status` lines that it writes.
 * The server stops when its input closes, also after a crash here, so none is ever left behind.
 */
export class ServerControl extends EventEmitter {
  phase = "stopped"; // stopped, starting, running, failed
  message = null;
  tunnel = "off"; // off, connecting, ready, failed
  tunnelMessage = null;
  home = null;
  away = null;
  /** When the last backup succeeded, and why the last one failed. */
  backup = { success: null, error: null };
  reports = { total: 0, unseen: 0 };
  #asked = new Map();
  #number = 0;
  #key = null;
  #child = null;
  #startedAt = 0;

  constructor({ script, dataDir, command = process.execPath, env = {} }) {
    super();
    Object.assign(this, { script, dataDir, command, env });
  }

  get isOn() { return this.#child !== null; }

  get connectLink() {
    if (this.phase !== "running" || !this.#key || !(this.home || this.away)) return null;
    const query = new URLSearchParams();
    if (this.away) query.set("away", this.away);
    if (this.home) query.set("home", this.home);
    query.set("key", this.#key);
    return `${appName(this.dataDir)}://server?${query}`;
  }

  start() {
    if (this.#child) return;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const log = createWriteStream(join(this.dataDir, "server.log"), { flags: "w", mode: 0o600 });
    const child = spawn(this.command, [this.script], {
      cwd: this.dataDir, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", DATA_DIR: this.dataDir, HUGSPER_MANAGED: "1", TUNNEL: process.env.TUNNEL ?? "1", CLOUDFLARED: findTool("cloudflared") ?? "cloudflared", ...this.env },
    });
    this.#child = child;
    this.#startedAt = Date.now();
    this.#set({ phase: "starting", message: null, tunnel: "connecting", tunnelMessage: null });
    child.stdin.on("error", () => {});
    child.stderr.pipe(log);
    let unread = "";
    child.stdout.setEncoding("utf8").on("data", (part) => {
      const lines = (unread + part).split("\n");
      unread = lines.pop();
      if (child === this.#child) lines.forEach((line) => this.#read(line));
    });
    child.on("error", (error) => this.#ended(child, error.message));
    child.on("close", () => this.#ended(child));
  }

  /** Resolves when the server and its tunnel are gone. */
  async stop() {
    const child = this.#child;
    this.#child = null;
    this.#set({ phase: "stopped", message: null, tunnel: "off", tunnelMessage: null, home: null, away: null });
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      const force = setTimeout(() => child.kill("SIGKILL"), 4_000);
      child.once("close", () => { clearTimeout(force); resolve(); });
      child.stdin.end();
    });
  }

  /** Asks the server something on the pipe between the two. Null when it does not run or does not answer. */
  ask(what, more = {}) {
    const child = this.#child;
    if (!child || this.phase !== "running") return Promise.resolve(null);
    const id = ++this.#number;
    return new Promise((resolve) => {
      const done = (data) => { clearTimeout(timer); this.#asked.delete(id); resolve(data); };
      const timer = setTimeout(done, 10_000, null);
      this.#asked.set(id, done);
      child.stdin.write(`${JSON.stringify({ ...more, id, ask: what })}\n`);
    });
  }

  #set(change) {
    Object.assign(this, change);
    this.emit("change");
  }

  #read(line) {
    if (line.startsWith("@answer ")) {
      try {
        const { id, data } = JSON.parse(line.slice(8));
        this.#asked.get(id)?.(data);
      } catch { /* not ours */ }
      return;
    }
    if (!line.startsWith("@status ")) return;
    let status;
    try { status = JSON.parse(line.slice(8)); } catch { return; }
    if (status.server === "running") {
      this.#key = status.key;
      this.#set({ phase: "running", home: status.home ?? null });
    } else if (status.server === "failed") this.#set({ phase: "failed", message: status.message ?? "The server could not start." });
    if (status.reports) this.#set({ reports: status.reports });
    if (status.backup) this.#set({ backup: status.backup });
    if (status.tunnel) this.#set({ tunnel: status.tunnel, tunnelMessage: status.message ?? null, away: status.away ?? null });
  }

  #ended(child, reason) {
    if (child !== this.#child) return;
    this.#child = null;
    const ranWell = Date.now() - this.#startedAt > 10_000;
    this.#set({
      phase: "failed", tunnel: "off", tunnelMessage: null, home: null, away: null,
      message: this.phase === "failed" ? this.message : reason ?? "The server stopped unexpectedly. See server.log in the data folder.",
    });
    if (ranWell) this.start();
  }
}
