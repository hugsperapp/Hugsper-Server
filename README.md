# Hugsper Server

Run your own server for the Hugsper app, on macOS, Windows, or Linux. Your messages, pictures, and recordings stay on your computer.

You can run it as an app with an icon in the menu bar or system tray, or without a screen on a small computer such as a Raspberry Pi.

## Quick start

You need [Node.js](https://nodejs.org) 24 or newer and Git.

```bash
git clone https://github.com/hugsperapp/Hugsper-Server.git hugsper-server
cd hugsper-server
npm install
npm run app
```

1. The Hugsper icon appears in the menu bar (macOS) or system tray (Windows, Linux). Two small lines at its top right mean that the server is running.
2. Click the icon and choose **Connect a Phone…**
3. Scan the code with the iPhone camera and open it in Hugsper. The Apple Watch follows its iPhone.
4. Do the same on the second iPhone.

Now both phones reach the server while they are on the same network as the computer. For everywhere else, see the next step.

### Reach it from anywhere

The app opens a free [Cloudflare tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/) by itself when the program `cloudflared` is installed. You need no account and no changes to your router.

| System | Install it with |
| --- | --- |
| macOS | `brew install cloudflared` |
| Windows | `winget install Cloudflare.cloudflared` |
| Linux | [packages from Cloudflare](https://pkg.cloudflare.com) |

Then choose **Stop Server** and **Start Server** once. The menu says "Reachable from anywhere" when it works.

The address of a free tunnel is new after every start. Phones learn it by themselves when Hugsper is opened at home. A phone that is away at that moment needs the code or link again. For an address that stays, see [Your own domain](#your-own-domain).

**An address that stays**, if you own a domain at Cloudflare:

1. In the [Cloudflare dashboard](https://one.dash.cloudflare.com/), open Networks, Tunnels, and create a tunnel of the type Cloudflared. Copy its token.
2. Add a public hostname to it, such as `home.example.com`, with the service `http://localhost:8787`.
3. Add both to `settings.json` in the data folder and restart the server: `{ "tunnelUrl": "https://home.example.com", "tunnelToken": "…" }`

The server runs the tunnel itself, so you need no command. It uses the free address until yours works, and then changes over by itself.

Keep the token secret. The computer still has to be on.

### Let friends use your server

Normally, everyone needs the server key from your connect code. With an address that stays, you can also let people in who have only the address. Add this to `settings.json` and restart the server:

```json
{ "openToApple": true }
```

They enter the address in Hugsper, or scan a code with it, and sign in with Apple. Accounts with only a name still need the key. Anyone who learns the address can then make an account and use your computer's space, so send it only to people you know. They never get the server key or your home address.

Every pair has a room of its own. A room belongs to two people. Nobody sees anything of another room, not even someone who is in both: no messages, health values, or distance, and not when the other person is there. Nobody new can join a room that two people have already shared. When two people have no room together any more, their health summaries, limits, and permissions for each other are deleted.

### Make an installer

`npm run build` makes an installer for the system you are on, in the folder `dist`. It has no signature, so macOS and Windows warn at the first start.

- **macOS:** Open it once, then choose System Settings, Privacy & Security, **Open Anyway**.
- **Windows:** Choose **More info**, then **Run anyway**.
- **Linux:** On GNOME, the tray icon needs the extension [AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/).

## Without a screen

```bash
npm install --omit=dev
TUNNEL=1 npm start
```

In a second terminal, `npm run link` shows the code for a phone.

On Windows, set the variable first: `$env:TUNNEL=1; npm start`.

### Docker

```bash
docker build -t hugsper-server .
docker run -d --name hugsper --restart unless-stopped -p 127.0.0.1:8787:8787 -v hugsper-data:/data -e PUBLIC_URL=https://love.example.org hugsper-server
docker exec hugsper node src/link.js
```

The image has no tunnel, so use it with your own domain. Backups must include the volume `hugsper-data`.

### Your own domain

Put a web server with HTTPS in front, and tell Hugsper the address with `PUBLIC_URL`. Every request then needs the server key. With [Caddy](https://caddyserver.com), this is the whole configuration:

```
love.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

Allow request bodies of at least 20 MB, and do not let the proxy hold back or cut requests that wait for up to 30 seconds.

## Settings

| Variable | Meaning | Default |
| --- | --- | --- |
| `PORT` | Port of the server | `8787` |
| `HOST` | Address it listens on. `127.0.0.1` allows only this computer | `0.0.0.0` |
| `DATA_DIR` | Folder for all data | see below |
| `TUNNEL` | `1` opens the free tunnel. The tray app always does | off |
| `PUBLIC_URL` | Your own HTTPS address, instead of the tunnel | none |
| `SUBSCRIPTIONS` | `1` for a server that is paid for with a subscription from the App Store. A server of your own does not need it | off |
| `SUBSCRIPTIONS_SANDBOX` | `1` also counts test purchases, which cost nothing | off |
| `TEST_ACCOUNTS` | `0` for a public server: everyone signs in with Apple, and no server key is needed | on |

### Notifications for a closed app

An open Hugsper app shows everything at once. A closed one is told by a notification, within seconds. There are two ways.

**Apple's push**, if you build the apps yourself with a paid Apple Developer account:

1. On [developer.apple.com](https://developer.apple.com/account/resources/authkeys/list), create a key with **Apple Push Notifications service (APNs)** for Sandbox and Production, and with **Sign in with Apple** for the main app ID. Apple lets you download it only once.
2. Put the file `AuthKey_XXXXXXXXXX.p8` into the data folder, without changing its name.
3. Create `settings.json` in the same folder with your team ID, or add it there: `{ "appleTeam": "XXXXXXXXXX" }`

The server notices this without a restart. Keep the key secret: whoever has it can send notifications to your apps. Apple learns the sender's name and what kind of thing happened. The devices get words, pictures, and readings from this server.

**The free app [ntfy](https://ntfy.sh)**, if there is no key. Each person turns it on in Hugsper under Settings, Notifications, and subscribes to the secret name shown there.

The messages pass through the service of ntfy, so they contain no names, words, places, or health values. The one exception is a care alert: it says who it is about, the reading, and the limit, once that person has accepted the terms that explain this. Before that, it only says what kind of alert it is. ntfy.sh takes 250 messages a day from one server. Hugsper uses at most 180. To use a notification server of your own, add to `settings.json`:

```json
{ "alertServer": "https://ntfy.example.org" }
```

## Your data

| Way to run it | Folder |
| --- | --- |
| App on macOS | `~/Library/Application Support/Hugsper Server` |
| App on Windows | `%APPDATA%\Hugsper Server` |
| App on Linux | `~/.config/Hugsper Server` |
| `npm start` | `data` in this folder |

The menu item **Show Data Folder** opens it.

- **Backups are made by themselves**, once a day while the server runs. See below.
- What you share is encrypted before it is written to the disk. This protects a lost disk or backup **without** `data-key`. It does not hide anything from the person who runs the server, and names and times are not encrypted.
- `server-key` is part of the connect link. Whoever has the link can reach your server and create an account on it. Share it only with your person. To shut everyone out who has the old link, stop the server, delete `server-key`, start it again, and connect your phones with the new code.
- On your home network, the app talks to the server without HTTPS, and no key is needed. Run it only in a network that you trust.

## Dashboard

**Dashboard…** in the menu of the tray app shows since when the server runs, its version, whether both addresses answer, push, free disk space, the size of the data, the last backup, how many people, rooms, and connected devices there are, the latest errors, and the reports. It shows no names and nothing that people shared. It opens on the server's computer only.

## Reports

When someone reports something in the app, the tray app tells you, and **Dashboard…** in its menu shows the report: when, what was written, and the numbers of the two accounts. Without the tray app, the output says so, and `node src/reports.js` shows them (with Docker: `docker exec <container> node src/reports.js`). Reports are read on the server's computer only; no address of the server hands them out. Someone has to look at each one. A report goes when the person who made it deletes their account.

## Backups

The server copies its data once a day. It keeps the last 7 copies, each in a folder of its own, such as `hugsper-20270105-030000`. Files that did not change are shared between them and take no space again.

- **Where:** next to the data folder, in a folder with the same name and ` Backups`. Better is another disk. Name it in `settings.json`: `"backupFolder": "/Volumes/Backup/Hugsper"`. `"backups": 14` keeps more.
- **The key is not in there.** Without `data-key`, nobody can read a backup, you neither. Copy the file `data-key` from the data folder **once, now**, to a safe place apart from the backups, such as a password manager. It never changes.
- **When it fails**, the tray app says so and why. It also fails when less than 2 GB would stay free. Without the tray app, read the output of the server.
- **What people deleted** stays in older backups until these are removed, at most as many days as copies are kept.
- With Docker, choose a folder that is a volume of its own.

**Restoring:**

1. Stop the server.
2. Rename the data folder, so that nothing is lost.
3. **Copy** the newest backup folder (not move), and give the copy the name of the data folder.
4. Put your copy of `data-key` into it.
5. Start the server and look whether your messages and pictures are there.

## Coming from Soulbeat Server

The server and the apps were called Soulbeat before. Everything goes on working, and you can change one thing at a time.

- **Mac, Windows, or Linux app:** quit Soulbeat Server, then open Hugsper Server. On its first start it copies the data folder to its new place, checks the copy, and leaves the old folder as it was. If it cannot, it says why and does not start. Turn **Open When I Sign In** off in the old app and on in the new one, so that only one of them starts. The system may ask again whether the new app may accept connections.
- **Without the app:** the database is renamed to `hugsper.sqlite` at the first start. Back up the folder before.
- **Docker:** keep your volume, such as `-v soulbeat-data:/data`. A new volume name would start with an empty server.
- Variables that begin with `SOULBEAT_` still work.
- Old and new apps can use the server at the same time. As long as one of them may be old, it hands out `soulbeat://` links, which the old app understands. In the new app, scan such a code or paste such a link from inside the app. When every device has the new app, add `"newNames": true` to `settings.json`.

## Updating

Stop the server and back up the data folder. Then:

```bash
git pull
npm install
npm run app
```

## Problems

| What you see | What helps |
| --- | --- |
| "Port 8787 is already in use" | Another Hugsper server is running. Quit it, or choose another `PORT` |
| "cloudflared is not installed" | Install it (see above), then stop and start the server |
| The phone does not connect at home | Both must be in the same network, not a guest network. Allow Hugsper Server in the firewall |
| It worked yesterday, but not today away from home | The free tunnel has a new address. Open the app at home once, or send the link from **Copy Connect Link** |
| The computer sleeps | Turn on **Keep Computer Awake While Running**. A closed laptop still sleeps |

More is in `server.log` in the data folder.

## What you are responsible for

If you run a server, you decide who uses it, and you are responsible for its data: its protection, backups, and the law where you live. The makers of Hugsper have no access to it and cannot restore anything.

Hugsper is not made for emergencies. In danger, call the emergency number.

The software comes as is, without any warranty. You may use and change it for anything that is not commercial. [LICENSE](LICENSE) has the exact terms.

## Working on it

```bash
npm test                                                       # all tests
node --test --test-name-pattern="health check" test/api.test.js   # one test, by name
```

[AGENTS.md](AGENTS.md) explains how the code is organized.
