// FileHop desktop app (Windows, macOS, Linux). Runs the FileHop core and shows its window.
'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Notification, nativeTheme, Menu } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const pkg = require('../package.json');
const { createFileHop } = require('../src/core');

// Packaging strips package.json's "build" section, so only rely on fields that survive it.
const APP_ID = 'com.filehop.app'; // must match build.appId in package.json
const RELEASES = `${String(pkg.homepage || 'https://github.com').replace(/\/$/, '')}/releases`;
const RELEASES_URL = `${RELEASES}/latest`;
const ICON = path.join(__dirname, '..', 'build', 'icon.png');
// FILEHOP_SMOKE=<file.png>: open the window hidden, capture it, report what loaded, and quit (used by tests).
const SMOKE = process.env.FILEHOP_SMOKE || null;
// FILEHOP_DEBUG_LOG=<file>: write what the app is doing to a file (a packaged app has no console).
const debug = (msg) => {
  if (process.env.FILEHOP_DEBUG_LOG) fs.appendFileSync(process.env.FILEHOP_DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`);
};
process.on('uncaughtException', (err) => debug(`uncaught: ${err && err.stack}`));

let core = null;
let win = null;
let quitConfirmed = false;
let autoUpdater = null;
let macUpdater = null; // macOS: FileHop's own updater (see mac-updater.js)
const updateState = { state: 'idle', version: null, percent: 0, manual: false, error: null };

// A test run must never touch a FileHop the user has open: give it its own app data and skip the
// one-copy-at-a-time check (which would otherwise bring the user's window to the front).
if (SMOKE) app.setPath('userData', path.join(require('node:os').tmpdir(), `filehop-smoke-${process.pid}`));

if (!SMOKE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(startApp).catch((err) => {
    debug(`start failed: ${err && err.stack}`);
    dialog.showErrorBox('FileHop couldn\'t start', String(err && err.message ? err.message : err));
    app.exit(1);
  });
}

if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

async function startApp() {
  debug(`starting: packaged=${app.isPackaged} userData=${app.getPath('userData')}`);
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  core = createFileHop({
    dataDir: process.env.FILEHOP_DATA_DIR || app.getPath('userData'),
    bind: process.env.FILEHOP_BIND || undefined,
    port: Number(process.env.FILEHOP_PORT) || undefined,
    onAttention: (t) => {
      showWindow({ focus: false });
      if (win && !win.isFocused()) {
        if (process.platform === 'win32') win.flashFrame(true);
        notify(`${t.peerName} wants to send you ${t.topCount === 1 ? t.label : `${t.topCount} items`}`, 'Open FileHop to accept or decline.');
      }
    },
    onFinished: (t) => {
      if (t.direction === 'in' && t.status === 'done' && win && !win.isFocused()) {
        notify(`Received ${t.label}`, `From ${t.peerName}`);
      }
    },
    // Keep the window frame, menus and native dialogs in the same light/dark mode as the page.
    onSettings: (s) => { nativeTheme.themeSource = s.theme; },
    log: (msg) => console.warn(msg),
  });
  nativeTheme.themeSource = core.settings().theme;
  try {
    await core.start();
  } catch (err) {
    const msg = err.code === 'ALREADY_RUNNING'
      ? 'FileHop is already running on this computer (maybe from a terminal). Close that copy first.'
      : err.message;
    dialog.showErrorBox('FileHop couldn\'t start', msg);
    app.exit(1);
    return;
  }
  debug(`core listening on ${core.url}`);
  registerIpc();
  createWindow();
  // Smoke tests skip the updater unless they are testing it (FILEHOP_UPDATE_LOG set).
  if (!SMOKE || process.env.FILEHOP_UPDATE_LOG) setupUpdater();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 760,
    minHeight: 540,
    title: 'FileHop',
    show: false,
    icon: ICON,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1c' : '#f4f4f4', // matches --bg in ui.html
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      offscreen: Boolean(SMOKE),
    },
  });
  const origin = new URL(core.url).origin;
  win.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== origin) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.once('ready-to-show', () => { if (!SMOKE) win.show(); });
  win.on('focus', () => { if (process.platform === 'win32') win.flashFrame(false); });
  win.on('close', (event) => {
    // On Windows and Linux closing the window quits FileHop; check first if that would cut off a transfer.
    if (process.platform !== 'darwin' && !confirmQuit()) event.preventDefault();
  });
  win.on('closed', () => { win = null; });
  win.webContents.on('did-fail-load', (_e, code, desc, url) => debug(`load failed ${code} ${desc} ${url}`));
  win.webContents.on('render-process-gone', (_e, d) => debug(`renderer gone: ${d.reason}`));
  win.webContents.on('did-finish-load', () => debug('page loaded'));
  if (SMOKE) win.webContents.once('did-finish-load', () => setTimeout(runSmoke, 1500));
  win.loadURL(core.url);
}

function showWindow({ focus = true } = {}) {
  if (!core) return;
  if (!win) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  if (focus) win.focus();
}

function confirmQuit() {
  if (quitConfirmed || !core || !core.isBusy()) { quitConfirmed = true; return true; }
  const choice = dialog.showMessageBoxSync(win || undefined, {
    type: 'warning',
    buttons: ['Keep FileHop open', 'Quit anyway'],
    defaultId: 0,
    cancelId: 0,
    message: 'A transfer is still in progress or waiting for an answer.',
    detail: 'Quitting now stops it.',
  });
  quitConfirmed = choice === 1;
  return quitConfirmed;
}

app.on('before-quit', (event) => { if (!confirmQuit()) event.preventDefault(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => showWindow()); // macOS: clicking the Dock icon brings the window back

function notify(title, body) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: ICON });
  n.on('click', () => showWindow());
  n.show();
}

// ---------------------------------------------------------------- calls from the window

function registerIpc() {
  const handle = (channel, fn) => ipcMain.handle(channel, async (event, ...args) => {
    // Only FileHop's own page may use these.
    const url = (event.senderFrame && event.senderFrame.url) || '';
    if (!url.startsWith(core.url)) throw new Error('Not allowed');
    return fn(...args);
  });
  const parent = () => win || undefined;

  handle('pick-files', async () => {
    const r = await dialog.showOpenDialog(parent(), { title: 'Choose files to send', properties: ['openFile', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });
  handle('pick-folders', async () => {
    const r = await dialog.showOpenDialog(parent(), { title: 'Choose folders to send', properties: ['openDirectory', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });
  handle('pick-receive-folder', async () => {
    const r = await dialog.showOpenDialog(parent(), {
      title: 'Save received files to',
      defaultPath: core.settings().receiveDir,
      properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
    });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('scan-paths', (paths) => core.scanPaths(paths));
  handle('send-paths', (peerId, paths) => core.sendPaths(peerId, paths));
  handle('update-status', () => ({ ...updateState }));
  handle('check-for-updates', () => { checkForUpdates(); return { ...updateState }; });
  handle('install-update', () => {
    const ready = macUpdater ? Boolean(macUpdater.ready) : Boolean(autoUpdater) && updateState.state === 'downloaded';
    if (!ready) return { ok: false, error: 'No update is ready yet' };
    if (core.isBusy()) return { ok: false, error: 'Wait until your transfers finish, then restart.' };
    quitConfirmed = true;
    if (macUpdater) {
      macUpdater.install({ relaunch: true });
      setImmediate(() => app.quit());
    } else {
      setImmediate(() => autoUpdater.quitAndInstall());
    }
    return { ok: true };
  });
  handle('open-releases', () => shell.openExternal(RELEASES_URL));
}

// ---------------------------------------------------------------- automatic updates (from GitHub Releases)

function sendUpdate(patch) {
  Object.assign(updateState, patch);
  if (win && !win.isDestroyed()) win.webContents.send('update', { ...updateState });
}

function checkForUpdates() {
  if (macUpdater) { macUpdater.check(); return; }
  if (!autoUpdater) return;
  autoUpdater.checkForUpdates().catch(() => { /* reported through the 'error' event */ });
}

function setupUpdater() {
  if (!app.isPackaged || process.env.FILEHOP_NO_UPDATE) { updateState.state = 'disabled'; return; }
  if (process.platform === 'darwin') {
    // Apple only lets apps signed with a paid certificate use its update mechanism, so on a Mac
    // FileHop downloads, checks and swaps in new versions itself.
    const { MacUpdater } = require('./mac-updater');
    const logFile = process.env.FILEHOP_UPDATE_LOG;
    macUpdater = new MacUpdater({
      releases: RELEASES,
      onState: sendUpdate,
      log: (m) => { if (logFile) fs.appendFileSync(logFile, `[mac] ${m}\n`); },
    });
    // Installs the downloaded version when FileHop quits, like the Windows updater does.
    app.on('will-quit', () => { if (macUpdater.ready && !SMOKE) macUpdater.install({ relaunch: false }); });
    setTimeout(checkForUpdates, 8_000);
    setInterval(checkForUpdates, 4 * 60 * 60 * 1000);
    return;
  }
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch {
    updateState.state = 'disabled';
    return;
  }
  // Linux only installs updates for AppImages; other Linux installs get a link to the download instead.
  const manual = process.platform === 'linux' && !process.env.APPIMAGE;
  autoUpdater.autoDownload = !manual;
  // In a smoke test nothing may be installed: app.exit() still fires the updater's install-on-quit.
  autoUpdater.autoInstallOnAppQuit = !SMOKE;
  if (process.env.FILEHOP_UPDATE_LOG) {
    const line = (lvl) => (msg) => fs.appendFileSync(process.env.FILEHOP_UPDATE_LOG, `[${lvl}] ${msg}\n`);
    autoUpdater.logger = { info: line('info'), warn: line('warn'), error: line('error'), debug: line('debug') };
  } else {
    autoUpdater.logger = null;
  }
  autoUpdater.on('checking-for-update', () => sendUpdate({ state: 'checking', error: null }));
  autoUpdater.on('update-not-available', () => sendUpdate({ state: 'current' }));
  autoUpdater.on('update-available', (info) => sendUpdate({ state: manual ? 'available' : 'downloading', version: info.version, manual, percent: 0 }));
  autoUpdater.on('download-progress', (p) => sendUpdate({ state: 'downloading', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => sendUpdate({ state: 'downloaded', version: info.version }));
  autoUpdater.on('error', (err) => sendUpdate({ state: 'error', error: String((err && err.message) || err).split('\n')[0].slice(0, 200) }));
  setTimeout(checkForUpdates, 8_000);
  setInterval(checkForUpdates, 4 * 60 * 60 * 1000);
}

// ---------------------------------------------------------------- smoke test

async function runSmoke() {
  const report = {};
  try {
    report.bridge = await win.webContents.executeJavaScript('typeof window.filehop === "object" && window.filehop.desktop === true');
    report.title = win.getTitle();
    report.name = await win.webContents.executeJavaScript('document.querySelector("#meName").textContent');
    report.peers = await win.webContents.executeJavaScript('[...document.querySelectorAll(".peer-name")].map((e) => e.textContent)');
    if (process.env.FILEHOP_SMOKE_SEND) {
      // Stage a folder the way "Choose folder" does, press Send, and wait for the transfer to end.
      const paths = JSON.stringify(process.env.FILEHOP_SMOKE_SEND.split(path.delimiter));
      await win.webContents.executeJavaScript(`stageDesktopPaths(${paths}).then(() => document.querySelector('#sendBtn').click())`);
      const end = Date.now() + 30_000;
      let t;
      while (Date.now() < end) {
        t = core.state().transfers.find((x) => x.direction === 'out');
        if (t && ['done', 'failed', 'declined', 'expired', 'cancelled'].includes(t.status)) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      report.sent = t ? { status: t.status, files: t.fileCount, bytes: t.totalBytes, fromDisk: t.fromDisk, error: t.error } : null;
      await new Promise((r) => setTimeout(r, 600));
    }
    if (process.env.FILEHOP_UPDATE_LOG) {
      // Wait for the update check (and download) to finish, then report. Nothing is installed:
      // install-on-quit is switched off in smoke tests (see setupUpdater).
      checkForUpdates();
      const end = Date.now() + 240_000;
      while (Date.now() < end && !['downloaded', 'current', 'error', 'available', 'disabled'].includes(updateState.state)) {
        await new Promise((r) => setTimeout(r, 500));
      }
      report.update = { ...updateState };
      report.bannerShown = await win.webContents.executeJavaScript('!document.querySelector("#updateBanner").hidden');
      // Mac update test only (CI): actually install what was downloaded once this process exits.
      if (process.env.FILEHOP_UPDATE_TEST_INSTALL && macUpdater && macUpdater.ready) report.installStarted = macUpdater.install({ relaunch: false });
    }
    if (process.env.FILEHOP_SMOKE_THEME) {
      await win.webContents.executeJavaScript(`api('/api/settings', { json: { theme: ${JSON.stringify(process.env.FILEHOP_SMOKE_THEME)} } }).then((s) => { state.settings = s; renderMe(); })`);
      await new Promise((r) => setTimeout(r, 400));
      report.theme = await win.webContents.executeJavaScript('document.documentElement.dataset.theme');
    }
    const img = await win.webContents.capturePage();
    fs.writeFileSync(SMOKE, img.toPNG());
    report.screenshot = SMOKE;
  } catch (err) {
    report.error = String(err && err.stack ? err.stack : err);
  }
  fs.writeFileSync(`${SMOKE}.json`, JSON.stringify(report, null, 2));
  quitConfirmed = true;
  await core.stop();
  app.exit(0);
}
