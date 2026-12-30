import { fileURLToPath } from "node:url";

export const config = {
  port: Number(process.env.PORT || 8787),
  host: process.env.HOST || "0.0.0.0",
  dataDir: process.env.DATA_DIR || fileURLToPath(new URL("../data", import.meta.url)),
  /** A fixed address, such as https://love.example.org, for servers with a domain of their own. */
  publicUrl: (process.env.PUBLIC_URL || "").replace(/\/+$/, "") || null,
  accessTtlSec: 60 * 60,
  refreshTtlSec: 60 * 60 * 24 * 30,
  inviteTtlSec: 60 * 60 * 24,
  presenceTimeoutSec: 30,
  // How long a closed connection may stay away before the person counts as gone.
  goneAfterMs: 2_500,
  repollGraceMs: 6_000,
  // Live voice and video wait longer: phones often change networks while someone speaks.
  liveGraceMs: 20_000,
  focusMaxMs: 12 * 60 * 60 * 1000,
  pollTimeoutMs: 25_000,
  reactionRateLimit: { windowMs: 10_000, max: 8 },
  attentionRateLimit: { windowMs: 60_000, max: 3 },
  hapticRateLimit: { windowMs: 10_000, max: 6 },
  tapRateLimit: { windowMs: 10_000, max: 24 },
  touchRateLimit: { windowMs: 1_000, max: 24 },
  allowedReactions: [
    "heart", "kiss", "smile", "laugh", "surprise", "hug", "wave", "yes", "no",
    "fire", "sad", "thinking", "sleepy", "thanks", "attention",
    "love", "wink", "blush", "cool", "cry", "angry", "clap", "party",
    "sparkle", "eyes", "pleading", "star", "moon", "sun", "coffee", "ok",
    "melting", "heartHands", "relieved", "smirk",
  ],
  allowedHaptics: ["here", "thinking", "love", "attention", "knock", "hug", "tickle", "breathe"],
  pages: ["us", "feelings", "sticky", "draw", "media", "talk", "notes", "today", "care", "reminders", "touches", "settings", "mirror"],
  /** How many people a room can ever have. What they share stays theirs, so a new person needs a new room. */
  roomCap: 2,
  joinRateLimit: { windowMs: 60_000, max: 10 },
  // A recorded conversation can be long.
  voiceMaxBytes: 40_000_000,
  // A GIF from the internet is kept as it is.
  stickerMaxBytes: 8_000_000,
  /** On the page of one person. */
  stickersPerPage: 200,
  /** All pictures of a room, also those that are only in messages. */
  stickersPerRoom: 1_000,
  audioChunkMaxBytes: 64_000,
  mediaMaxBytes: 12_000_000,
  mediaRateLimit: { windowMs: 10_000, max: 20 },
  videoChunkMaxBytes: 2_000_000,
  // Free tunnels pass at most 100 MB at once, so films arrive in parts.
  videoPartMaxBytes: 12_000_000,
  videoMaxBytes: 1_500_000_000,
  soundMaxMs: 15_500,
  // Sounds for notifications: 1.5 seconds, and a little room for rounding.
  tuneMaxMs: 1_550,
  tuneMaxBytes: 400_000,
  tunesPerRoom: 20,
  termsVersion: "2026-12-30",
  /** Accounts that need only a name. "0" is for a server that everyone may use: then people sign in with Apple, and no server key is needed. */
  testAccounts: process.env.TEST_ACCOUNTS !== "0",
  /**
   * "1" is for a server that is paid for: without a subscription, people can still read, export, and delete, but add nothing.
   * Off, nothing is sold and nothing is refused. `SUBSCRIPTIONS_SANDBOX=1` also counts test purchases, which cost nothing.
   */
  subscriptions: {
    needed: process.env.SUBSCRIPTIONS === "1",
    sandbox: process.env.SUBSCRIPTIONS_SANDBOX === "1",
    bundles: ["app.hugsper.phone"],
    products: ["app.hugsper.hosting.month", "app.hugsper.hosting.year"],
  },
  signInRateLimit: { windowMs: 60_000, max: 20 },
  // The app before and after the rename. Apple's user id belongs to the developer team, so it is the same in both.
  appleAudiences: ["app.hugsper.phone", "app.hugsper.phone.watchapp", "app.soulbeat.phone", "app.soulbeat.phone.watchapp"],
};
