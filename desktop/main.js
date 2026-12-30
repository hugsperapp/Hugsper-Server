import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, powerSaveBlocker, shell, Tray } from "electron";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { setting } from "../src/names.js";
import { moveData } from "./move.js";
import { ServerControl } from "./server.js";

const here = dirname(fileURLToPath(import.meta.url));
const mac = process.platform === "darwin";
// `HUGSPER_APP_DATA` is for trying the move of the data with made-up folders.
const appData = setting("APP_DATA") || app.getPath("appData");
const dataDir = process.env.DATA_DIR || join(appData, "Hugsper Server");
// Before anything writes into the new folder, the data from before the rename is copied into it.
let moved = null, moveError = null;
if (!process.env.DATA_DIR) {
  try { moved = moveData(join(appData, "Soulbeat Server"), dataDir); } catch (error) { moveError = error; }
}
// The window's own files stay apart from the data of the server.
if (!moveError) app.setPath("userData", join(dataDir, "desktop"));

const choicesPath = join(dataDir, "desktop", "choices.json");
let choices = { keepsAwake: true };
try { choices = { ...choices, ...JSON.parse(readFileSync(choicesPath, "utf8")) }; } catch { /* first start */ }
function saveChoices() {
  mkdirSync(dirname(choicesPath), { recursive: true });
  writeFileSync(choicesPath, JSON.stringify(choices));
}

const server = new ServerControl({ script: join(here, "..", "src", "index.js"), dataDir });
let tray = null;
let connectWindow = null;
let dashboardWindow = null;
let blocker = null;
let quitting = false;

const icon = (name) => {
  const image = nativeImage.createFromPath(join(here, "icons", mac ? `${name}Template.png` : `${name}.png`));
  if (mac) image.setTemplateImage(true);
  return image;
};

const serverLine = () => ({ stopped: "Server is stopped", starting: "Server is starting…", running: "Server is running", failed: server.message })[server.phase];
const tunnelLine = () => ({ off: "Not reachable from the internet", connecting: "Opening the tunnel…", ready: "Reachable from anywhere", failed: `Home network only. ${server.tunnelMessage ?? ""}`.trim() })[server.tunnel];

const backupLine = () => server.backup.error ? `Backup failed: ${server.backup.error}`
  : server.backup.success ? `Last backup: ${new Date(server.backup.success).toLocaleString()}` : "No backup yet";

let toldFailure = null;
/** A failed backup must not go unnoticed: once for each reason. */
function tellFailedBackup() {
  const { error } = server.backup;
  if (error && error !== toldFailure) new Notification({ title: "Hugsper Server: the backup failed", body: error }).show();
  toldFailure = error;
}

let toldReports = 0;
function tellNewReport() {
  const { unseen } = server.reports;
  if (setting("CHECK")) return;
  if (unseen > toldReports) {
    const notice = new Notification({ title: "Hugsper Server: a new report", body: "Someone reported something. Open it to read it." });
    notice.on("click", openDashboard);
    notice.show();
  }
  toldReports = unseen;
}

function menu() {
  return Menu.buildFromTemplate([
    { label: serverLine(), enabled: false },
    ...(server.isOn ? [{ label: tunnelLine(), enabled: false }, { label: backupLine(), enabled: false }] : []),
    { type: "separator" },
    { label: server.reports.unseen ? `Dashboard… (${server.reports.unseen} new report${server.reports.unseen === 1 ? "" : "s"})` : "Dashboard…", enabled: server.phase === "running", click: openDashboard },
    server.isOn ? { label: "Stop Server", click: () => server.stop() } : { label: "Start Server", click: () => server.start() },
    { type: "separator" },
    { label: "Connect a Phone…", enabled: Boolean(server.connectLink), click: openConnect },
    { label: "Copy Connect Link", enabled: Boolean(server.connectLink), click: () => clipboard.writeText(server.connectLink) },
    { type: "separator" },
    { label: "Keep Computer Awake While Running", type: "checkbox", checked: choices.keepsAwake, click: (item) => { choices.keepsAwake = item.checked; saveChoices(); refresh(); } },
    { label: "Open When I Sign In", type: "checkbox", checked: opensAtLogin(), click: (item) => setOpensAtLogin(item.checked) },
    { label: "Show Data Folder", click: () => shell.openPath(dataDir) },
    { type: "separator" },
    { label: "Quit Hugsper Server", accelerator: "CommandOrControl+Q", click: () => app.quit() },
  ]);
}

function refresh() {
  if (!tray) return;
  tray.setImage(icon(server.phase === "failed" || (server.isOn && server.backup.error) ? "error" : server.phase === "running" ? "on" : "off"));
  tellFailedBackup();
  tellNewReport();
  tray.setToolTip(`Hugsper Server: ${serverLine()}`);
  tray.setContextMenu(menu());
  // A sleeping computer cannot answer anyone. The screen may still turn off.
  const wanted = choices.keepsAwake && server.isOn;
  if (wanted && blocker === null) blocker = powerSaveBlocker.start("prevent-app-suspension");
  if (!wanted && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
  connectWindow?.webContents.send("changed");
  dashboardWindow?.webContents.send("changed");
}

// MARK: Opening by itself

const autostart = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "autostart");
const autostartPath = join(autostart, "hugsper-server.desktop"), oldAutostartPath = join(autostart, "soulbeat-server.desktop");
function opensAtLogin() { return process.platform === "linux" ? existsSync(autostartPath) : app.getLoginItemSettings().openAtLogin; }
function setOpensAtLogin(on) {
  if (process.platform !== "linux") app.setLoginItemSettings({ openAtLogin: on });
  else if (!on) rmSync(autostartPath, { force: true });
  else {
    mkdirSync(dirname(autostartPath), { recursive: true });
    const command = process.env.APPIMAGE || process.execPath;
    writeFileSync(autostartPath, `[Desktop Entry]\nType=Application\nName=Hugsper Server\nExec="${command}"${app.isPackaged ? "" : ` "${join(here, "..")}"`}\nX-GNOME-Autostart-enabled=true\n`);
  }
  refresh();
}

// MARK: The code for a phone

/** A window of this app only. It shows a file of the app, and goes nowhere else. */
function openWindow(page, options) {
  const window = new BrowserWindow({
    fullscreenable: false, backgroundColor: "#1b0a14", autoHideMenuBar: true, icon: join(here, "icons", "app.png"),
    webPreferences: { preload: join(here, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false }, ...options,
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.loadFile(join(here, page));
  if (mac) app.focus({ steal: true });
  return window;
}

function openConnect() {
  if (connectWindow) { connectWindow.show(); return; }
  connectWindow = openWindow("connect.html", { width: 380, height: 540, resizable: false, maximizable: false, title: "Connect a phone" });
  connectWindow.on("closed", () => { connectWindow = null; });
}

function openDashboard() {
  if (dashboardWindow) { dashboardWindow.show(); return; }
  dashboardWindow = openWindow("dashboard.html", { width: 640, height: 820, minWidth: 420, title: "Dashboard" });
  dashboardWindow.on("closed", () => { dashboardWindow = null; });
}

ipcMain.handle("dashboard", () => server.ask("dashboard"));
ipcMain.handle("reports", () => server.ask("reports"));
ipcMain.handle("seen", (_, ids) => server.ask("seen", { ids: Array.isArray(ids) ? ids.map(String) : [] }));

ipcMain.handle("connect", async () => {
  const link = server.connectLink;
  return { code: link ? await QRCode.toDataURL(link, { width: 480, margin: 1 }) : null, away: Boolean(server.away) };
});
ipcMain.handle("copy", () => { if (server.connectLink) clipboard.writeText(server.connectLink); });

/** Shown once, after the data was copied from the app before the rename. */
function tellMoved() {
  // On Linux the start at sign-in is a file, so it can be handed over. Elsewhere the system keeps it for each app.
  if (process.platform === "linux") {
    if (!existsSync(oldAutostartPath)) return;
    setOpensAtLogin(true);
    rmSync(oldAutostartPath, { force: true });
    return;
  }
  void dialog.showMessageBox({ type: "info", message: "Your data was copied to Hugsper Server", detail: "The old folder was not changed.\n\nIf Soulbeat Server opened when you signed in: turn that off there or in the system settings, and turn on Open When I Sign In here." });
}

/** For the automatic check: opens the window, saves what it shows, and quits. */
function check() {
  const done = async () => {
    if (server.phase !== "running" || !server.connectLink) return;
    server.off("change", done);
    const dashboard = setting("CHECK_PAGE") === "dashboard";
    if (dashboard) openDashboard(); else openConnect();
    const window = dashboard ? dashboardWindow : connectWindow;
    window.webContents.once("did-finish-load", () => setTimeout(async () => {
      writeFileSync(setting("CHECK"), (await window.webContents.capturePage()).toPNG());
      console.log(menu().items.map((item) => item.label).filter(Boolean).join(" | "));
      app.quit();
    }, dashboard ? 3_000 : 1_000));
  };
  server.on("change", done);
}

// MARK: Life

if (moveError) app.whenReady().then(() => { dialog.showErrorBox("Hugsper Server did not start", moveError.message); app.exit(1); });
else if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (server.connectLink) openConnect(); });
  app.on("window-all-closed", () => { /* it lives in the tray */ });
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    server.stop().finally(() => app.quit());
  });
  if (mac) app.dock?.hide();
  // Not awaited: Electron is only ready after this file has run to its end.
  app.whenReady().then(() => {
    tray = new Tray(icon("off"));
    server.on("change", refresh);
    server.start();
    refresh();
    if (setting("CHECK")) check();
    else if (moved === "moved") tellMoved();
  });
}
