import { readFileSync } from "node:fs";
import { join } from "node:path";
import QRCode from "qrcode";
import { homeAddress } from "./access.js";
import { config } from "./config.js";
import { appName } from "./names.js";

/** Shows the link that connects a phone, for servers without a screen of their own. */
const read = (name) => { try { return readFileSync(join(config.dataDir, name), "utf8").trim(); } catch { return ""; } };
const key = read("server-key");
if (!key) {
  console.error("Start the server first. Its key is made at the first start.");
  process.exit(1);
}
const away = config.publicUrl || read("public-address");
const home = config.publicUrl ? null : homeAddress(config.port);
const query = new URLSearchParams();
if (away) query.set("away", away);
if (home) query.set("home", home);
query.set("key", key);
const link = `${appName(config.dataDir)}://server?${query}`;
console.log(await QRCode.toString(link, { type: "terminal", small: true }));
console.log(link);
console.log("\nShare this only with your person. It opens your server to whoever has it.");
