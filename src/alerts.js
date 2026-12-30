import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appName } from "./names.js";

/**
 * Another way to be told what happened, for servers without a key for Apple's push (see `apns.js`).
 *
 * Each person can get an address of their own at a notification service that understands ntfy (https://ntfy.sh), and
 * listen to it with that app. `settings.json` in the data folder can name another service of this kind:
 * { "alertServer": "https://ntfy.example.org" }.
 * There is no address that hears of everyone, because rooms are kept apart.
 */
export function createAlerts({ dataDir, send = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const isAddress = (url) => /^https?:\/\//.test(url);

  const server = () => {
    let own = null;
    try { own = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).alertServer; } catch { /* none */ }
    return (isAddress(own) ? own : "https://ntfy.sh").replace(/\/+$/, "");
  };

  /** Tells one person. True when the service took it. */
  async function tell(topic, { text, page, urgent = false }) {
    for (const wait of [0, 3_000]) {
      await pause(wait);
      try {
        const answer = await send(`${server()}/${topic}`, { method: "POST", body: text, signal: AbortSignal.timeout(8_000), headers: { title: "Hugsper", priority: urgent ? "high" : "default", tags: "heart", click: `${appName(dataDir)}://open/${page}` } });
        if (answer.ok) return true;
      } catch { /* tried again */ }
    }
    return false;
  }

  return { tell, server };
}
