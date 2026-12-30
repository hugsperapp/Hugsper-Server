# AGENTS.md

Guidance for coding agents and people who work on this server. `CLAUDE.md` imports this file.

This repository may be shared with everyone. Never put anything into it that belongs to the source of the apps, or private data: names, addresses, keys, or a data folder.

## Overview

- Node 22.13 or newer, SQLite through `node:sqlite`, no framework, and one process. The server itself has no dependencies. `qrcode` is only for the connect code; Electron and electron-builder are only for the tray app.
- `src/app.js` matches paths by hand for accounts, rooms, invites, and presence, then hands over to `features.js` and one file per topic. Handlers return `true` once they have answered.
- Everything has to work on macOS, Windows, and Linux. Make paths with `node:path` and `fileURLToPath`, never with `URL.pathname`. Set no variables in npm scripts.

## One event log

`appendEvent` in `app.js` writes to the table `events` with a growing `revision` and tells the connected devices. They follow over SSE (`/stream`) or long poll (`/poll`). `presence`, `health`, `receipt`, `nearness`, and `recording` are passed on but not stored. An event with `to` in its payload is only for that person.

Connections, rate limits, live voice, and live video are in memory, so they assume one process.

Live voice and video outlast a lost connection: presence ends after `goneAfterMs`, a conversation only after `liveGraceMs` without any sign of the device. A goodbye ends both at once. Pictures wait at most 1.2 seconds for a slow phone and then go on from a complete one, because waiting video holds up the voice. The answer to the camera is held back meanwhile, so that its app sends less. `test/live.test.js` checks this.

The schema is in `db.js`. A new column in an existing table also needs an entry in its list of added columns.

## Sticky notes and the thread

A sticky note (`stickies.js`; `/notes` is the Notes page) is a canvas of its own. Its lines carry its id in the column `events.note`, in the clear, so that SQL can find them. The note with `main` is the canvas of old apps: its lines have `note` empty, its base is in `canvas_bases`, and only it goes into the drawings archive. It gets its row when it is first needed, also for drawings from before. Keep it that way: an earlier server must still open the database. Such a server draws the lines of all notes on one canvas, so going back to one mixes them.

`thread.js` puts words, pictures, voice messages, and notes together in the order of time. A new kind of content in the conversation needs a source there. Either person can delete anything in the conversation, for both, whoever sent it; editing stays with the writer. A deletion is an event with `removed: true` (`media.changed`, `voice.changed`, `message.removed`), which also wakes the other app. A video without `media.sent` is a recorded call.

`shared.js` (`/shared`) lists all pictures, videos, or voice messages of a room, newest or largest first, with the bytes each takes on the disk: its files, and its marks in the database. It sorts everything before it cuts a page. Sizes are kept in memory, because files never change once their row is there. A missing file has the size `null`, never 0. A new kind of file for an entry has to be counted there too.

## Rules that must hold

- **Rooms are separate worlds** (`apart.js`). `room_people` remembers everyone who was ever in a room, and a room fits `config.roomCap` people, so nobody new can read what a pair left behind. Anything about two people goes through `sharedRoom`, and anything about presence takes a room. A person in two rooms must look like two people who know nothing of each other. Whoever leaves gets nothing more, also on open connections, and `forgetStrangers` deletes what one shared with the other. `test/apart.test.js` walks through every address with someone from another room: add new routes there.
- **Encryption** (`vault.js`): content is sealed with AES-256-GCM before it is written, and opened by the database wrapper when it is read. A new column or file with content must be added to the list there. The content cannot be searched with SQL.
- **Blocking** works in both directions. Respect `visibleTo`, `blockedEitherWay`, and `canSendToRoom`.
- **Recording** (`approvals.js`): one approval for voice, one for video, and with it the person's shared screen. Earlier apps know a single question; its yes never becomes a new approval, and a no always counts for everything. `test/approvals.test.js` plays both kinds of app.
- **Health** is shared per value and person, and off until allowed.
- **Positions** never leave the server as distance (`nearness.js`).
- **Workouts** (`workouts.js`): the other person is told once that one has ended, only with the consents `workouts` and `active` together. The number of the workout is the key, and one that overlaps a known one counts as the same. Notices are kept for a day (`forgetWorkouts`). Apple's push says only that it was a workout.
- **Access** (`access.js`): accounts with only a name are not verified, so requests from outside need the server key. `TEST_ACCOUNTS=0` turns off both, for a public server where everyone signs in with Apple. Never turn off only one of them. `"openToApple": true` in `settings.json` lets in people without the key, but only with Sign in with Apple, and they learn neither the key nor the home address (`isGuest`). An account with only a name gets no answer from outside without the key, even with a valid session.
- **Subscriptions** (`subscriptions.js`) are off by default, and then nothing is ever refused. With `SUBSCRIPTIONS=1`, a room without one can be read, exported, left, and deleted, but nothing can be added (402, `subscription_required`). A new route that ends or takes back something belongs in the list `FREE`. One subscription covers one room and both people in it. Only what Apple signed counts (`storeSignature.js`: the chain up to Apple's root, the marks in the certificates, the app, the product, the environment), and what is older never replaces what is newer. Apple's news arrive at `/v1/store/notifications`. Never make the root or the environment "Xcode" a setting: anyone could then sign purchases. Nothing is deleted yet when the 30 days after the end are over.
- **Push** (`apns.js`): what goes to Apple holds the name and the kind of news, never words, places, or health values. Quiet times are kept per device; only a test that the person asks for ignores them.
- `retention.js` and the text of `/v1/privacy` state the same periods. Change them together.
- **Reports and the dashboard** have no route: the tray app asks the server on their pipe (`control.js`). Keep it that way, because the tunnel's requests arrive from this computer too.
- **Backups** (`backup.js`) run once a day. They never hold `data-key`. Whatever is new in the data folder is copied along, so keep secrets that must not be in a backup out of it or add them to the list there. `VACUUM INTO` writes the database.
- **What is gone is gone** (`forget.js`): rows, events in the log, and files. An event that holds something private needs a way out when its source is deleted, as care alerts and the lines of a drawing have. `test/gone.test.js` checks this. A room goes with its last person. Files without a row are cleared after a day, but not when they are older than every account, because then the database is a new one.
- `config.termsVersion` has to match the version in the app. Otherwise nobody is asked to agree.

## Two names

The apps were called Soulbeat before the server was renamed to Hugsper, and both kinds may use one server. Keep accepting both: headers `x-hugsper-*` and `x-soulbeat-*`, both sealed content types, both Sign in with Apple audiences, and `SOULBEAT_*` variables (`setting` in `names.js`). A new app names itself in `app` when it registers for push; without that, `apns.js` uses the old topics. An account is found by Apple's user id alone, which is the same for all apps of one developer team. `appName` in `names.js` says which name the server hands out. The marks `sb1:` and `SBV1` and the salt `soulbeat-data` in `vault.js` are part of the encrypted data: never rename them.

`desktop/move.js` copies the data folder from the old app's place. It only reads the old folder, never merges two folders, and never lets the server start empty when there is old data it cannot copy. To try it, set `HUGSPER_APP_DATA` to a folder with made-up data, and `TUNNEL=0`.

## Tray app

`desktop/main.js` is the menu and the window, `desktop/server.js` starts `src/index.js` as a process of its own and reads its `@status` lines. The server stops when its input closes. Do not await `app.whenReady()` at the top level: the app then never becomes ready.

`HUGSPER_CHECK=/tmp/window.png npm run app` opens the connect window, saves a picture of it, and quits. Use another `PORT` and `DATA_DIR` for this, so that it does not touch a real server.

The icons in `desktop/icons` have the shape of the app icon. Files that end in `Template` are for macOS, which colors them itself.

## Evidence

The tray app was run on macOS only. Windows and Linux are covered by the checks in `.github/workflows/check.yml`, once the repository is on GitHub.
