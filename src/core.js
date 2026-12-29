/*
 * FileHop core: send files and folders between computers on the same network.
 *
 * The two computers talk to each other directly. There is no cloud service,
 * no account and no third-party server involved:
 *   - Discovery: each copy announces itself with a UDP broadcast on the local network.
 *   - Transfer:  the sender streams files straight to the receiver over HTTP on the LAN,
 *                and the receiver must accept every transfer before anything is written.
 *
 * createFileHop() returns one independent instance (several can run in one process, which
 * the tests use). The desktop app (electron/main.js) and the command line (src/cli.js) both
 * build on it. Only Node.js built-in modules are used here.
 */
'use strict';

const http = require('node:http');
const dgram = require('node:dgram');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { pipeline, Transform } = require('node:stream');
const { spawn, execFile } = require('node:child_process');

const APP_NAME = 'FileHop';
const VERSION = require('../package.json').version;
const PROTOCOL = 1;
const DEFAULT_PORT = 48620;
const DEFAULT_DISCOVERY_PORT = 48621;
const OFFER_TIMEOUT_MS = 120_000;   // how long a send request waits for the receiver to accept
const IDLE_TIMEOUT_MS = 90_000;     // an active transfer with no traffic for this long is abandoned
const PEER_TTL_MS = 13_000;         // a device that stops announcing disappears after this long
const ANNOUNCE_EVERY_MS = 4_000;
const MAX_ENTRIES = 500_000;
const PARALLEL_FILES = 3;           // files in flight at once per transfer
const PART_SUFFIX = '.filehop-part';
const JUNK_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '.localized']);
const FINAL = new Set(['done', 'failed', 'declined', 'expired', 'cancelled']);
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const THEMES = new Set(['system', 'light', 'dark']);
const RESERVED_WIN = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;

// ================================================================ stateless helpers

function defaultDataDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), APP_NAME);
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', APP_NAME);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'filehop');
}

function cleanName(s) {
  if (typeof s !== 'string') return '';
  return s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
}

function newId() { return crypto.randomBytes(12).toString('hex'); }
function httpError(status, message) { return Object.assign(new Error(message), { status }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sendJson(res, status, obj) {
  if (res.headersSent || res.destroyed || (res.socket && res.socket.destroyed)) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readAll(stream, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    stream.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        stream.destroy();
        reject(httpError(413, 'Request too large'));
        return;
      }
      chunks.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    stream.on('aborted', () => reject(new Error('Connection closed')));
  });
}

async function readJson(req, limit = 1 << 20) {
  const buf = await readAll(req, limit);
  try { return JSON.parse(buf.toString('utf8') || '{}'); } catch { throw httpError(400, 'Invalid JSON'); }
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function normalizeIp(ip) { return ip && ip.startsWith('::ffff:') ? ip.slice(7) : (ip || ''); }
function isLoopback(ip) { ip = normalizeIp(ip); return ip === '::1' || ip.startsWith('127.'); }
function isLocalHostHeader(host) {
  if (!host) return false;
  const h = host.replace(/:\d+$/, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

function ipToInt(ip) { return ip.split('.').reduce((acc, o) => ((acc << 8) | (Number(o) & 255)) >>> 0, 0); }
function intToIp(n) { return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.'); }

function ipv4Interfaces() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) out.push(a);
    }
  }
  return out;
}

function localAddresses() {
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : ip.startsWith('169.254.') ? 4 : 3);
  const all = [...new Set(ipv4Interfaces().map((a) => a.address))].sort((a, b) => rank(a) - rank(b));
  // Self-assigned 169.254.x.x addresses are useless to type in elsewhere; show them only if nothing else exists.
  const useful = all.filter((ip) => !ip.startsWith('169.254.'));
  return useful.length ? useful : all;
}

function parseAddress(input) {
  const s = String(input || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  let host;
  let port = DEFAULT_PORT;
  let m;
  if ((m = s.match(/^\[([0-9a-f:.%]+)\](?::(\d+))?$/i))) { host = m[1]; if (m[2]) port = Number(m[2]); }
  else if ((s.match(/:/g) || []).length > 1) host = s; // bare IPv6
  else if ((m = s.match(/^([^:]+):(\d+)$/))) { host = m[1]; port = Number(m[2]); }
  else host = s;
  if (!host || !/^[a-z0-9.\-:%_]+$/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port, key: host.includes(':') ? `[${host}]:${port}` : `${host}:${port}` };
}

function labelFor(topNames) {
  if (!topNames.length) return 'Empty folder';
  return topNames.length === 1 ? topNames[0] : `${topNames[0]} + ${topNames.length - 1} more`;
}

function withSuffix(name, n, isDir) {
  const ext = isDir ? '' : path.extname(name);
  const base = ext && ext !== name ? name.slice(0, -ext.length) : name;
  return `${base} (${n})${ext}`;
}

// ---- file names coming from another computer are never trusted

function sanitizeSegment(s) {
  let x = s.normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_');
  x = x.replace(/[. ]+$/, ''); // Windows drops trailing dots and spaces
  if (!x) x = '_';
  if (RESERVED_WIN.test(x)) x = `_${x}`;
  while (Buffer.byteLength(x) > 240) x = x.slice(0, -1);
  return x;
}

function sanitizeRelPath(p) {
  if (typeof p !== 'string' || !p || p.length > 4096) return null;
  const parts = p.split(/[\\/]+/).filter((s) => s.length && s !== '.');
  if (!parts.length || parts.length > 100) return null;
  if (parts.some((s) => s === '..')) return null;
  if (/^[a-z]:$/i.test(parts[0])) return null; // drive letter
  return parts.map(sanitizeSegment);
}

// Validate and clean an incoming list of files, making every destination path unique.
function buildIncomingManifest(items, dirs) {
  if (!Array.isArray(items) || (dirs !== undefined && !Array.isArray(dirs))) throw httpError(400, 'Invalid file list');
  dirs = dirs || [];
  if (items.length + dirs.length === 0) throw httpError(400, 'Nothing to send');
  if (items.length + dirs.length > MAX_ENTRIES) throw httpError(400, 'Too many files in one transfer');
  const key = (segs) => (CASE_INSENSITIVE_FS ? segs.join('/').toLowerCase() : segs.join('/'));

  const files = [];
  let totalBytes = 0;
  for (const it of items) {
    if (!it || !Number.isSafeInteger(it.size) || it.size < 0) throw httpError(400, 'Invalid file size');
    const segs = sanitizeRelPath(it.path);
    if (!segs) throw httpError(400, `Unsafe file name: ${String(it.path).slice(0, 200)}`);
    files.push({ segs, size: it.size });
    totalBytes += it.size;
  }
  const dirList = [];
  for (const d of dirs) {
    const segs = sanitizeRelPath(d);
    if (!segs) throw httpError(400, `Unsafe folder name: ${String(d).slice(0, 200)}`);
    dirList.push(segs);
  }

  // Folder paths implied by the files and empty folders.
  const dirKeys = new Set();
  for (const f of files) for (let k = 1; k < f.segs.length; k++) dirKeys.add(key(f.segs.slice(0, k)));
  for (const d of dirList) for (let k = 1; k <= d.length; k++) dirKeys.add(key(d.slice(0, k)));

  // Two files can collide after cleaning (or by case on Windows/macOS): rename the later one.
  const fileKeys = new Set();
  for (const f of files) {
    let n = 1;
    const original = f.segs[f.segs.length - 1];
    while (fileKeys.has(key(f.segs)) || dirKeys.has(key(f.segs))) {
      f.segs[f.segs.length - 1] = withSuffix(original, n++, false);
    }
    fileKeys.add(key(f.segs));
  }

  const topNames = [];
  const topIsDir = new Map();
  const seenTop = new Set();
  for (const segs of [...files.map((f) => f.segs), ...dirList]) {
    const k = CASE_INSENSITIVE_FS ? segs[0].toLowerCase() : segs[0];
    if (!seenTop.has(k)) { seenTop.add(k); topNames.push(segs[0]); }
  }
  for (const f of files) if (f.segs.length > 1) topIsDir.set(f.segs[0], true);
  for (const d of dirList) topIsDir.set(d[0], true);
  return { files, dirs: dirList, totalBytes, topNames, topIsDir };
}

async function freeSpace(dir) {
  let p = dir;
  for (let k = 0; k < 64; k++) {
    try {
      const s = await fsp.statfs(p);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      const parent = path.dirname(p);
      if (parent === p) return null;
      p = parent;
    }
  }
  return null;
}

// Expand files and folders on this computer into a send list (relative paths keep folder structure).
async function collectPaths(paths) {
  const out = { items: [], dirs: [], groups: [], skipped: 0 };
  const usedTop = new Set();
  const norm = (s) => (CASE_INSENSITIVE_FS ? s.toLowerCase() : s);

  async function walk(absDir, rel, group) {
    let entries;
    try { entries = await fsp.readdir(absDir, { withFileTypes: true }); } catch { out.skipped++; return; }
    const visible = entries.filter((e) => !JUNK_FILES.has(e.name.toLowerCase()));
    if (!visible.length) { out.dirs.push(rel); return; }
    for (const e of visible) {
      const abs = path.join(absDir, e.name);
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) { await walk(abs, r, group); continue; }
      if (!e.isFile() && !e.isSymbolicLink()) continue; // sockets, devices...
      let st;
      try { st = await fsp.stat(abs); } catch { out.skipped++; continue; }
      if (!st.isFile()) continue; // links to folders are not followed (they can loop)
      out.items.push({ abs, rel: r, size: st.size });
      group.files++;
      group.bytes += st.size;
    }
  }

  for (const p of paths) {
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw httpError(400, 'Invalid path');
    const abs = path.resolve(p);
    let st;
    try { st = await fsp.stat(abs); } catch (e) { throw httpError(400, `Can't open ${abs} (${e.code || e.message})`); }
    const base = path.basename(abs) || abs.replace(/[:\\/]+$/, '') || 'Drive';
    let name = base;
    for (let n = 2; usedTop.has(norm(name)); n++) name = withSuffix(base, n, st.isDirectory());
    usedTop.add(norm(name));
    const group = { path: abs, name, isDir: st.isDirectory(), files: 0, bytes: 0 };
    if (st.isDirectory()) await walk(abs, name, group);
    else if (st.isFile()) { out.items.push({ abs, rel: name, size: st.size }); group.files = 1; group.bytes = st.size; }
    else continue;
    out.groups.push(group);
  }
  return out;
}

// ---- what kind of computer this is (shown to the others as a picture of that kind of machine)

const DEVICE_KINDS = new Set(['laptop', 'allinone', 'mini', 'studio', 'tower', 'desktop']);

// Only accept a well-formed device description from another computer.
function cleanDevice(d) {
  if (!d || typeof d !== 'object' || !DEVICE_KINDS.has(d.kind)) return null;
  return { kind: d.kind, model: cleanName(String(d.model || '')).slice(0, 48), apple: d.apple === true };
}

const JUNK_MODEL = /to be filled|system product name|system manufacturer|default string|o\.?e\.?m|not applicable|not specified|^none$|^x+$|^\s*$/i;
const MAKERS = [[/asustek|^asus/i, 'ASUS'], [/micro-?star/i, 'MSI'], [/hewlett|^hp\b/i, 'HP'], [/lenovo/i, 'Lenovo'],
  [/dell/i, 'Dell'], [/acer/i, 'Acer'], [/gigabyte/i, 'Gigabyte'], [/microsoft/i, 'Microsoft'], [/samsung/i, 'Samsung'],
  [/razer/i, 'Razer'], [/framework/i, 'Framework'], [/intel/i, 'Intel'], [/apple/i, 'Apple']];

function modelName(maker, model) {
  maker = String(maker || '').trim();
  model = String(model || '').trim();
  if (JUNK_MODEL.test(model)) model = '';
  if (JUNK_MODEL.test(maker)) maker = '';
  const short = (MAKERS.find(([re]) => re.test(maker)) || [null, maker.replace(/,?\s*(inc\.?|corporation|corp\.?|co\.?,?\s*ltd\.?|ltd\.?|gmbh|limited)$/i, '')])[1];
  if (!model) return '';
  return cleanName(short && !model.toLowerCase().includes(short.toLowerCase()) ? `${short} ${model}` : model).slice(0, 48);
}

// SMBIOS chassis types (the same numbers on Windows and Linux).
function kindFromChassis(type, hasBattery) {
  if ([8, 9, 10, 11, 12, 14, 18, 21, 30, 31, 32].includes(type)) return 'laptop';
  if (type === 13) return 'allinone';
  if ([4, 5, 34, 35, 36].includes(type)) return 'mini';
  if ([3, 6, 7, 15, 16, 17, 23, 24].includes(type)) return 'tower';
  return hasBattery ? 'laptop' : 'tower';
}

function runQuiet(cmd, argv, timeout) {
  return new Promise((resolve, reject) => {
    execFile(cmd, argv, { timeout, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

async function detectDevice() {
  try {
    if (process.platform === 'darwin') {
      const hw = JSON.parse(await runQuiet('system_profiler', ['SPHardwareDataType', '-json'], 10_000)).SPHardwareDataType?.[0] || {};
      const name = String(hw.machine_name || '');
      const kind = /macbook/i.test(name) ? 'laptop' : /mini/i.test(name) ? 'mini' : /studio/i.test(name) ? 'studio'
        : /mac pro/i.test(name) ? 'tower' : /imac/i.test(name) ? 'allinone' : 'desktop';
      return { kind, model: cleanName(name).slice(0, 48), apple: true };
    }
    if (process.platform === 'win32') {
      const script = '$e = Get-CimInstance Win32_SystemEnclosure; $c = Get-CimInstance Win32_ComputerSystem; '
        + '$p = Get-CimInstance Win32_ComputerSystemProduct; $b = @(Get-CimInstance Win32_Battery).Count; '
        + '[pscustomobject]@{ chassis = @($e.ChassisTypes); maker = $c.Manufacturer; model = $c.Model; version = $p.Version; battery = $b } | ConvertTo-Json -Compress';
      const d = JSON.parse(await runQuiet('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 20_000));
      const chassis = Array.isArray(d.chassis) ? Number(d.chassis[0]) : Number(d.chassis);
      // Lenovo puts the friendly name ("ThinkPad X1 Carbon") in Version and a part number in Model.
      const model = /lenovo/i.test(d.maker || '') && d.version && !JUNK_MODEL.test(d.version) ? d.version : d.model;
      return { kind: kindFromChassis(chassis, d.battery > 0), model: modelName(d.maker, model), apple: false };
    }
    const read = (file) => fsp.readFile(`/sys/class/dmi/id/${file}`, 'utf8').then((x) => x.trim(), () => '');
    const [type, vendor, product] = await Promise.all([read('chassis_type'), read('sys_vendor'), read('product_name')]);
    const battery = (await fsp.readdir('/sys/class/power_supply').catch(() => [])).some((n) => /^BAT/i.test(n));
    return { kind: kindFromChassis(Number(type), battery), model: modelName(vendor, product), apple: false };
  } catch {
    return { kind: 'desktop', model: '', apple: process.platform === 'darwin' };
  }
}

function spawnDetached(cmd, argv, opts = {}) {
  try {
    const child = spawn(cmd, argv, { detached: true, stdio: 'ignore', windowsHide: false, ...opts });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

function revealPath(p, select) {
  if (process.platform === 'win32') {
    spawnDetached('explorer.exe', [select ? `/select,"${p}"` : `"${p}"`], { windowsVerbatimArguments: true });
  } else if (process.platform === 'darwin') {
    spawnDetached('open', select ? ['-R', p] : [p]);
  } else {
    spawnDetached('xdg-open', [select ? path.dirname(p) : p]);
  }
}

// Native folder chooser for the browser-based window (the desktop app uses its own dialogs).
function pickFolderNative(initial) {
  return new Promise((resolve) => {
    const done = (err, stdout) => resolve(err ? (err.code === 1 ? { path: null } : { unsupported: true }) : { path: String(stdout).trim() || null });
    if (process.platform === 'win32') {
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$d.Description = "Choose where FileHop saves received files"',
        '$d.ShowNewFolderButton = $true',
        'if ($env:FILEHOP_INITIAL -and (Test-Path -LiteralPath $env:FILEHOP_INITIAL)) { $d.SelectedPath = $env:FILEHOP_INITIAL }',
        'if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }',
      ].join('\n');
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { env: { ...process.env, FILEHOP_INITIAL: initial }, windowsHide: true }, (err, stdout) => resolve(err ? { unsupported: true } : { path: String(stdout).trim() || null }));
    } else if (process.platform === 'darwin') {
      execFile('osascript', ['-e', 'POSIX path of (choose folder with prompt "Choose where FileHop saves received files")'], done);
    } else {
      execFile('zenity', ['--file-selection', '--directory', '--title=Choose where FileHop saves received files', `--filename=${initial}/`], done);
    }
  });
}

// ================================================================ one FileHop instance

/**
 * @param {object} [options]
 * @param {number} [options.port]            TCP port to try first (next ones are tried if busy)
 * @param {string} [options.bind]            listen on one address only (default: every interface)
 * @param {string} [options.dataDir]         where config.json lives
 * @param {string} [options.name]            device name override
 * @param {number} [options.discoveryPort]   UDP port for finding other computers
 * @param {string} [options.discoveryTargets] "host:port,..." to announce to instead of broadcasting (tests)
 * @param {(t: object, windowOpen: boolean) => void} [options.onAttention] a send request just arrived
 * @param {(t: object) => void} [options.onFinished] a transfer ended (any outcome)
 * @param {(s: object) => void} [options.onSettings] settings were changed in the window
 * @param {(msg: string) => void} [options.log]
 */
function createFileHop(options = {}) {
  const opts = {
    port: DEFAULT_PORT,
    bind: null,
    dataDir: defaultDataDir(),
    name: null,
    discoveryPort: Number(process.env.FILEHOP_DISCOVERY_PORT) || DEFAULT_DISCOVERY_PORT,
    discoveryTargets: process.env.FILEHOP_DISCOVERY_TARGETS || null,
    onAttention: null,
    onFinished: null,
    log: (msg) => console.warn(msg),
    ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
  };

  // ---------------------------------------------------------------- settings

  const dataDir = path.resolve(opts.dataDir);
  const configPath = path.join(dataDir, 'config.json');
  const config = loadConfig();

  function loadConfig() {
    let c = {};
    try { c = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch { /* first run */ }
    const conf = {
      id: typeof c.id === 'string' && /^[a-f0-9]{32}$/.test(c.id) ? c.id : crypto.randomBytes(16).toString('hex'),
      name: cleanName(c.name) || cleanName(os.hostname()) || 'My computer',
      receiveDir: typeof c.receiveDir === 'string' && path.isAbsolute(c.receiveDir)
        ? c.receiveDir
        : path.join(os.homedir(), 'Downloads', APP_NAME),
      manualPeers: Array.isArray(c.manualPeers) ? c.manualPeers.filter((x) => typeof x === 'string').slice(0, 50) : [],
      theme: THEMES.has(c.theme) ? c.theme : 'system',
    };
    if (opts.name && cleanName(opts.name)) conf.name = cleanName(opts.name);
    return conf;
  }

  function saveConfig() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = configPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
    fs.renameSync(tmp, configPath);
  }

  const UI_TOKEN = crypto.randomBytes(24).toString('hex');
  let actualPort = opts.port;
  let uiHtml = '';
  let iconSvg = '';
  let devicesJs = '';
  const timers = [];

  // ---------------------------------------------------------------- live updates to the window (SSE)

  const sseClients = new Set();

  function emit(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) res.write(msg);
  }

  function openSse(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write(`event: init\ndata: ${JSON.stringify(fullState())}\n\n`);
    sseClients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
  }

  function meInfo() {
    return { id: config.id, name: config.name, platform: process.platform, device, port: actualPort, addresses: localAddresses(), version: VERSION };
  }
  function settingsView() { return { name: config.name, receiveDir: config.receiveDir, theme: config.theme }; }
  function fullState() {
    return { me: meInfo(), settings: settingsView(), peers: peerList(), transfers: [...transfers.values()].map(pubTransfer) };
  }

  // ---------------------------------------------------------------- peers & discovery

  const peers = new Map(); // id -> { id, name, platform, device, host, port, lastSeen, hostSeen, manualAddr }
  let device = { kind: null, model: '', apple: process.platform === 'darwin' }; // filled in by detectDevice()

  function publicPeer(p) {
    return { id: p.id, name: p.name, platform: p.platform, device: p.device, host: p.host, port: p.port, manual: Boolean(p.manualAddr) };
  }
  function peerList() {
    return [...peers.values()].sort((a, b) => a.name.localeCompare(b.name)).map(publicPeer);
  }

  const existing0 = (id) => peers.has(id);

  function upsertPeer(info, manualAddr) {
    if (!info || typeof info.id !== 'string' || !/^[a-f0-9]{32}$/.test(info.id) || info.id === config.id) return null;
    const port = Number(info.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !info.host) return null;
    const name = cleanName(info.name) || 'Unknown device';
    const platform = typeof info.platform === 'string' ? info.platform.slice(0, 16) : '';
    const dev = cleanDevice(info.device) || (existing0(info.id) && peers.get(info.id).device) || null;
    const now = Date.now();
    const existing = peers.get(info.id);
    const p = existing || { id: info.id, hostSeen: 0 };
    // A computer on two networks (say Wi-Fi and Ethernet) is heard on both; keep one address while it works.
    const keepHost = existing && existing.host !== info.host && now - existing.hostSeen < 8000;
    const host = keepHost ? existing.host : info.host;
    const changed = !existing || p.name !== name || p.host !== host || p.port !== port || p.platform !== platform
      || JSON.stringify(p.device) !== JSON.stringify(dev) || (manualAddr && p.manualAddr !== manualAddr);
    Object.assign(p, { name, platform, device: dev, host, port: keepHost ? existing.port : port, lastSeen: now });
    if (!keepHost) p.hostSeen = now;
    if (manualAddr) p.manualAddr = manualAddr;
    peers.set(p.id, p);
    if (changed) emit('peers', peerList());
    return p;
  }

  function prunePeers() {
    const now = Date.now();
    let changed = false;
    for (const [id, p] of peers) {
      if (now - p.lastSeen > PEER_TTL_MS) { peers.delete(id); changed = true; }
    }
    if (changed) emit('peers', peerList());
  }

  function helloInfo() {
    return { app: 'filehop', proto: PROTOCOL, id: config.id, name: config.name, platform: process.platform, device, port: actualPort, version: VERSION };
  }

  // Sent when we contact another computer directly, so it learns about us too
  // (this makes "Add by IP" work even when broadcasts are blocked in one direction).
  function selfHeaders() {
    return {
      'x-filehop-id': config.id,
      'x-filehop-name': encodeURIComponent(config.name),
      'x-filehop-port': String(actualPort),
      'x-filehop-platform': process.platform,
      'x-filehop-device': encodeURIComponent(JSON.stringify(device)),
    };
  }

  function learnFromHeaders(req) {
    const id = req.headers['x-filehop-id'];
    if (!id) return;
    let name = '';
    try { name = decodeURIComponent(req.headers['x-filehop-name'] || ''); } catch { /* ignore */ }
    let dev = null;
    try { dev = JSON.parse(decodeURIComponent(req.headers['x-filehop-device'] || 'null')); } catch { /* ignore */ }
    upsertPeer({ id, name, platform: req.headers['x-filehop-platform'], device: dev, port: req.headers['x-filehop-port'], host: normalizeIp(req.socket.remoteAddress) });
  }

  let udp = null;

  function discoveryTargets() {
    if (opts.discoveryTargets) {
      return String(opts.discoveryTargets).split(',').map((s) => {
        const [host, port] = s.trim().split(':');
        return { host, port: Number(port) || opts.discoveryPort };
      });
    }
    const hosts = new Set(['255.255.255.255']);
    for (const a of ipv4Interfaces()) {
      const ip = ipToInt(a.address);
      const mask = ipToInt(a.netmask);
      hosts.add(intToIp((ip | (~mask >>> 0)) >>> 0));
    }
    return [...hosts].map((host) => ({ host, port: opts.discoveryPort }));
  }

  function sendAnnouncement(kind, target) {
    if (!udp) return;
    const buf = Buffer.from(JSON.stringify({ ...helloInfo(), kind }));
    for (const t of target ? [target] : discoveryTargets()) {
      udp.send(buf, t.port, t.host, () => { /* unreachable networks are fine */ });
    }
  }

  function startDiscovery() {
    udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    udp.on('error', (err) => opts.log(`Discovery problem: ${err.message} (devices can still be added by IP)`));
    udp.on('message', (buf, rinfo) => {
      if (buf.length > 4096) return;
      let m;
      try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
      if (!m || m.app !== 'filehop' || m.proto !== PROTOCOL || m.id === config.id) return;
      const isNew = !peers.has(m.id);
      upsertPeer({ id: m.id, name: m.name, platform: m.platform, device: m.device, port: m.port, host: rinfo.address });
      if (m.kind === 'hello' || (isNew && m.kind !== 'reply')) {
        sendAnnouncement('reply', { host: rinfo.address, port: rinfo.port });
      }
    });
    udp.bind(opts.discoveryPort, opts.bind || undefined, () => {
      try { udp.setBroadcast(true); } catch { /* ignore */ }
      sendAnnouncement('hello');
      timers.push(setInterval(() => sendAnnouncement('announce'), ANNOUNCE_EVERY_MS));
    });
  }

  let pollingManual = false;
  async function pollManualPeers() {
    if (pollingManual) return;
    pollingManual = true;
    try {
      await Promise.all(config.manualPeers.map(async (addr) => {
        const a = parseAddress(addr);
        if (!a) return;
        try {
          const r = await peerJson(a.host, a.port, 'GET', '/peer/hello', undefined, { timeout: 3000, headers: selfHeaders() });
          if (r.status === 200 && r.data.app === 'filehop') upsertPeer({ ...r.data, host: a.host }, addr);
        } catch { /* offline right now */ }
      }));
    } finally { pollingManual = false; }
  }

  // ---------------------------------------------------------------- talking to other computers

  const jsonAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  const fileAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });

  function peerJson(host, port, method, pathq, body, { timeout = 15_000, headers = {}, track } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = http.request({
        host, port, method, path: pathq, agent: jsonAgent,
        headers: { ...headers, ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}) },
      }, (res) => {
        readAll(res, 4 << 20).then((buf) => {
          track?.delete(req);
          let data = {};
          try { data = JSON.parse(buf.toString('utf8') || '{}'); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, data });
        }, (e) => { track?.delete(req); reject(e); });
      });
      track?.add(req);
      req.setTimeout(timeout, () => req.destroy(new Error('Timed out')));
      req.on('error', (e) => { track?.delete(req); reject(e); });
      req.end(payload);
    });
  }

  // ---------------------------------------------------------------- transfers

  const transfers = new Map(); // id -> transfer (both directions)
  const sessions = new Map();  // incoming session id -> transfer

  function makeTransfer(fields) {
    const t = {
      id: newId(), createdAt: Date.now(), finishedAt: null, error: null,
      bytesDone: 0, filesDone: 0, lastActivity: Date.now(),
      _inflight: new Set(), _dirty: false, ...fields,
    };
    transfers.set(t.id, t);
    return t;
  }

  function pubTransfer(t) {
    return {
      id: t.id,
      direction: t.direction,
      status: t.status,
      error: t.error,
      peerId: t.peerId || null,
      peerName: t.peerName,
      peerHost: t.peerHost || null,
      label: t.label,
      topNames: t.topNames.slice(0, 12),
      topIsDir: t.topNames.slice(0, 12).map((n) => t.topIsDir.has(n)),
      topCount: t.topNames.length,
      fileCount: t.fileCount,
      totalBytes: t.totalBytes,
      bytesDone: Math.max(0, Math.min(t.bytesDone, t.totalBytes)),
      filesDone: t.filesDone,
      createdAt: t.createdAt,
      finishedAt: t.finishedAt,
      saveDir: t.direction === 'in' ? (t.saveDir || config.receiveDir) : null,
      freeBytes: t.freeBytes ?? null,
      canOpen: t.direction === 'in' && t.status === 'done',
      fromDisk: Boolean(t._sources),
    };
  }

  function updateTransfer(t) { t._dirty = false; emit('transfer', pubTransfer(t)); }
  function markDirty(t) { t._dirty = true; }

  function finishTransfer(t, status, error) {
    if (FINAL.has(t.status)) return false;
    t.status = status;
    t.error = error || null;
    t.finishedAt = Date.now();
    for (const r of t._inflight) { try { r.destroy(); } catch { /* ignore */ } }
    t._inflight.clear();
    updateTransfer(t);
    try { opts.onFinished?.(pubTransfer(t)); } catch { /* ignore */ }
    return true;
  }

  // Pick top-level names that don't clash with anything already in the receive folder
  // (or with another transfer arriving into it at the same moment).
  function claimTopNames(t, dir) {
    const norm = (s) => (CASE_INSENSITIVE_FS ? s.toLowerCase() : s);
    const reserved = new Set();
    for (const o of transfers.values()) {
      if (o !== t && o.direction === 'in' && o.status === 'active' && o.saveDir === dir) {
        for (const n of o._claimed.values()) reserved.add(norm(n));
      }
    }
    const claimed = new Map();
    for (const name of t._manifest.topNames) {
      const isDir = t._manifest.topIsDir.get(name) === true;
      let candidate = name;
      let n = 1;
      while (reserved.has(norm(candidate)) || fs.existsSync(path.join(dir, candidate))
        || fs.existsSync(path.join(dir, candidate + PART_SUFFIX))) {
        candidate = withSuffix(name, n++, isDir);
      }
      reserved.add(norm(candidate));
      claimed.set(norm(name), candidate);
    }
    return claimed;
  }

  async function prepareIncoming(t) {
    const dir = path.resolve(config.receiveDir);
    await fsp.mkdir(dir, { recursive: true });
    t.saveDir = dir;
    t._claimed = claimTopNames(t, dir);
    const norm = (s) => (CASE_INSENSITIVE_FS ? s.toLowerCase() : s);
    const dest = (segs) => {
      const full = path.resolve(dir, t._claimed.get(norm(segs[0])), ...segs.slice(1));
      if (!full.startsWith(dir + path.sep)) throw new Error('Unsafe path');
      return full;
    };
    t._files = t._manifest.files.map((f) => ({ dest: dest(f.segs), size: f.size, done: false, writing: false, sha256: null }));
    t._dirs = t._manifest.dirs.map(dest);
    t._topPaths = [...t._claimed.values()].map((n) => path.join(dir, n));
    t.session = newId();
    t.token = crypto.randomBytes(24).toString('hex');
    sessions.set(t.session, t);
  }

  async function finalizeIncoming(t) {
    for (const d of t._dirs) await fsp.mkdir(d, { recursive: true }).catch(() => {});
    finishTransfer(t, 'done');
  }

  // ---------------------------------------------------------------- receiving side (/peer/*)

  async function handlePeer(req, res, url) {
    const p = url.pathname;
    if (req.method === 'GET' && p === '/peer/hello') { learnFromHeaders(req); return sendJson(res, 200, helloInfo()); }
    if (req.method === 'POST' && p === '/peer/offer') return peerOffer(req, res);
    if (req.method === 'PUT' && p === '/peer/file') return peerFile(req, res, url);
    if (req.method === 'POST' && p === '/peer/done') return peerDone(req, res, url);
    if (req.method === 'POST' && p === '/peer/cancel') return peerCancel(req, res, url);
    if (req.method === 'GET' && p === '/peer/status') {
      const t = sessionFor(req, url);
      if (!t) return sendJson(res, 404, { error: 'Unknown transfer' });
      return sendJson(res, 200, { status: t.status, error: t.error, filesDone: t.filesDone });
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  function sessionFor(req, url) {
    const t = sessions.get(url.searchParams.get('session') || '');
    return t && safeEqual(req.headers['x-filehop-token'], t.token) ? t : null;
  }

  async function peerOffer(req, res) {
    const body = await readJson(req, 128 << 20);
    if (body.proto !== PROTOCOL) return sendJson(res, 400, { error: 'The other computer is running an incompatible version of FileHop' });
    const pending = [...transfers.values()].filter((x) => x.status === 'incoming').length;
    if (pending >= 5) return sendJson(res, 429, { error: 'Too many requests are waiting for an answer' });

    const manifest = buildIncomingManifest(body.items, body.dirs);
    const from = body.from || {};
    const host = normalizeIp(req.socket.remoteAddress);
    if (from.id) upsertPeer({ id: from.id, name: from.name, platform: from.platform, device: from.device, port: from.port, host });

    const t = makeTransfer({
      direction: 'in',
      status: 'incoming',
      peerId: typeof from.id === 'string' ? from.id : null,
      peerName: cleanName(from.name) || 'Unknown device',
      peerHost: host,
      fileCount: manifest.files.length,
      totalBytes: manifest.totalBytes,
      topNames: manifest.topNames,
      topIsDir: new Set(manifest.topIsDir.keys()),
      label: labelFor(manifest.topNames),
      freeBytes: await freeSpace(config.receiveDir),
      _manifest: manifest,
      _claimed: new Map(),
    });
    updateTransfer(t);
    try { opts.onAttention?.(pubTransfer(t), sseClients.size > 0); } catch { /* ignore */ }

    const decision = await new Promise((resolve) => {
      let settled = false;
      const decide = (d) => { if (!settled) { settled = true; clearTimeout(timer); resolve(d); } };
      const timer = setTimeout(() => decide('expired'), OFFER_TIMEOUT_MS);
      t._decide = decide;
      res.on('close', () => { if (!res.writableEnded) decide('cancelled'); });
    });
    t._decide = null;

    if (decision === 'accept') {
      try {
        await prepareIncoming(t);
      } catch (e) {
        finishTransfer(t, 'failed', `Couldn't prepare the folder: ${e.message}`);
        return sendJson(res, 500, { error: `The receiver couldn't prepare its folder: ${e.message}` });
      }
      if (res.destroyed || res.writableEnded) { finishTransfer(t, 'cancelled', 'Cancelled by sender'); return; }
      t.status = 'active';
      t.lastActivity = Date.now();
      updateTransfer(t);
      return sendJson(res, 200, { accepted: true, session: t.session, token: t.token });
    }
    const status = decision === 'decline' ? 'declined' : decision;
    finishTransfer(t, status, decision === 'cancelled' ? 'Cancelled by sender' : decision === 'expired' ? 'Not answered in time' : null);
    return sendJson(res, 200, { accepted: false, reason: status });
  }

  async function peerFile(req, res, url) {
    const t = sessionFor(req, url);
    if (!t) return sendJson(res, 404, { error: 'Unknown transfer' });
    if (t.status !== 'active') {
      return sendJson(res, 409, { stop: true, error: t.status === 'cancelled' ? (t.error || 'Cancelled') : `Transfer ${t.status}` });
    }
    const i = Number(url.searchParams.get('i'));
    const f = Number.isInteger(i) ? t._files[i] : undefined;
    if (!f) return sendJson(res, 400, { error: 'Unknown file' });
    if (f.done) return sendJson(res, 200, { ok: true, already: true, sha256: f.sha256 });
    if (f.writing) return sendJson(res, 409, { error: 'That file is already being received, try again' });
    if (Number(req.headers['content-length']) !== f.size) return sendJson(res, 400, { error: 'File size does not match' });

    f.writing = true;
    t.lastActivity = Date.now();
    try {
      await fsp.mkdir(path.dirname(f.dest), { recursive: true });
    } catch (e) {
      f.writing = false;
      return sendJson(res, 500, { error: `Couldn't create folder: ${e.message}` });
    }
    const part = f.dest + PART_SUFFIX;
    const hash = crypto.createHash('sha256');
    let got = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        got += chunk.length;
        if (got > f.size) return cb(new Error('Received more data than expected'));
        hash.update(chunk);
        t.bytesDone += chunk.length;
        t.lastActivity = Date.now();
        markDirty(t);
        cb(null, chunk);
      },
    });
    t._inflight.add(req);
    pipeline(req, counter, fs.createWriteStream(part), async (err) => {
      t._inflight.delete(req);
      if (!err && got !== f.size) err = new Error('File arrived incomplete');
      if (!err && t.status !== 'active') err = new Error('Transfer stopped');
      if (!err) {
        try { await fsp.rename(part, f.dest); } catch (e) { err = e; }
      }
      f.writing = false;
      if (err) {
        t.bytesDone -= got;
        markDirty(t);
        fsp.unlink(part).catch(() => {});
        const stop = t.status !== 'active';
        return sendJson(res, stop ? 409 : 500, { stop, error: stop ? (t.error || 'Transfer stopped') : err.message });
      }
      f.done = true;
      f.sha256 = hash.digest('hex');
      t.filesDone++;
      t.lastActivity = Date.now();
      markDirty(t);
      sendJson(res, 200, { ok: true, sha256: f.sha256 });
    });
  }

  async function peerDone(req, res, url) {
    const t = sessionFor(req, url);
    if (!t) return sendJson(res, 404, { error: 'Unknown transfer' });
    if (t.status === 'done') return sendJson(res, 200, { ok: true });
    if (t.status !== 'active') return sendJson(res, 409, { stop: true, error: t.error || `Transfer ${t.status}` });
    const missing = t._files.filter((f) => !f.done).length;
    if (missing) return sendJson(res, 409, { error: `${missing} file(s) never arrived` });
    await finalizeIncoming(t);
    return sendJson(res, 200, { ok: true });
  }

  async function peerCancel(req, res, url) {
    const t = sessionFor(req, url);
    if (!t) return sendJson(res, 404, { error: 'Unknown transfer' });
    let reason = 'Cancelled by sender';
    let failed = false;
    try {
      const b = await readJson(req, 16 << 10);
      if (b.reason === 'failed') { failed = true; reason = `Sender stopped: ${cleanName(String(b.error || 'error'))}`; }
    } catch { /* ignore */ }
    finishTransfer(t, failed ? 'failed' : 'cancelled', reason);
    return sendJson(res, 200, { ok: true });
  }

  // ---------------------------------------------------------------- sending side

  function topInfo(paths) {
    const seen = new Set();
    const topNames = [];
    const topIsDir = new Set();
    for (const p of paths) {
      const parts = p.split(/[\\/]+/).filter(Boolean);
      const top = parts[0];
      if (!top) continue;
      if (!seen.has(top)) { seen.add(top); topNames.push(top); }
      if (parts.length > 1) topIsDir.add(top);
    }
    return { topNames, topIsDir };
  }

  // Ask the other computer to accept; resolves once it has answered (the transfer is then active or finished).
  async function createOutgoing(peer, items, dirs, sources) {
    let totalBytes = 0;
    for (const it of items) totalBytes += it.size;
    const { topNames, topIsDir } = topInfo([...items.map((x) => x.path), ...dirs]);
    for (const d of dirs) { const top = d.split(/[\\/]+/).filter(Boolean)[0]; if (top) topIsDir.add(top); }
    const t = makeTransfer({
      direction: 'out',
      status: 'waiting',
      peerId: peer.id,
      peerName: peer.name,
      peerHost: peer.host,
      peerPort: peer.port,
      items: items.map((x) => ({ path: x.path, size: x.size })),
      itemDone: new Uint8Array(items.length),
      fileCount: items.length,
      totalBytes,
      topNames,
      topIsDir,
      label: labelFor(topNames),
      _sources: sources || null,
    });
    updateTransfer(t);

    let r;
    try {
      r = await peerJson(peer.host, peer.port, 'POST', '/peer/offer', {
        proto: PROTOCOL,
        from: { id: config.id, name: config.name, platform: process.platform, device, port: actualPort },
        items: t.items,
        dirs,
      }, { timeout: OFFER_TIMEOUT_MS + 20_000, track: t._inflight });
    } catch (e) {
      finishTransfer(t, 'failed', `Couldn't reach ${peer.name}: ${e.message}`);
      return t;
    }
    if (t.status !== 'waiting') {
      // Cancelled here while the other side was deciding.
      if (r.data.accepted) notifyPeerCancel(t, r.data.session, r.data.token);
      return t;
    }
    if (r.status !== 200) {
      finishTransfer(t, 'failed', r.data.error || `${peer.name} answered with an error (HTTP ${r.status})`);
    } else if (!r.data.accepted) {
      const reason = r.data.reason;
      finishTransfer(t, reason === 'expired' ? 'expired' : reason === 'cancelled' ? 'cancelled' : 'declined',
        reason === 'expired' ? `${peer.name} didn't answer in time` : null);
    } else {
      t.session = r.data.session;
      t.token = r.data.token;
      t.status = 'active';
      t.lastActivity = Date.now();
      updateTransfer(t);
      if (sources) {
        runDiskUploads(t).catch((e) => {
          finishTransfer(t, 'failed', e.message);
          notifyPeerCancel(t, t.session, t.token, { reason: 'failed', error: e.message });
        });
      }
    }
    return t;
  }

  function notifyPeerCancel(t, session = t.session, token = t.token, extra = {}) {
    if (!session) return;
    peerJson(t.peerHost, t.peerPort, 'POST', `/peer/cancel?session=${session}`, extra, { headers: { 'x-filehop-token': token }, timeout: 5000 })
      .catch(() => {});
  }

  // After an upload breaks, ask the receiver whether the transfer is still on (it may have been cancelled there).
  async function probeRemote(t) {
    if (t.direction !== 'out' || t.status !== 'active' || !t.session) return;
    let r;
    try {
      r = await peerJson(t.peerHost, t.peerPort, 'GET', `/peer/status?session=${t.session}`, undefined, { headers: { 'x-filehop-token': t.token }, timeout: 4000 });
    } catch { return; } // unreachable right now: retries decide
    if (t.status !== 'active') return;
    if (r.status === 404) finishTransfer(t, 'failed', `${t.peerName} no longer knows about this transfer (was FileHop restarted there?)`);
    else if (r.status === 200 && r.data.status === 'cancelled') finishTransfer(t, 'cancelled', `Cancelled by ${t.peerName}`);
    else if (r.status === 200 && r.data.status !== 'active') finishTransfer(t, 'failed', r.data.error || `${t.peerName} stopped the transfer`);
  }

  // Stream one file (from disk, or relayed from the browser window) to the receiver, verifying its checksum.
  function relayToPeer(t, i, src) {
    const item = t.items[i];
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      let sent = 0;
      let settled = false;
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          sent += chunk.length;
          if (sent > item.size) return cb(new Error(`${item.path} is bigger than when it was selected`));
          hash.update(chunk);
          t.bytesDone += chunk.length;
          t.lastActivity = Date.now();
          markDirty(t);
          cb(null, chunk);
        },
      });
      const out = http.request({
        host: t.peerHost,
        port: t.peerPort,
        method: 'PUT',
        agent: fileAgent,
        path: `/peer/file?session=${t.session}&i=${i}`,
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(item.size), 'x-filehop-token': t.token },
      });
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        t._inflight.delete(out);
        if (err) {
          t.bytesDone -= sent;
          markDirty(t);
          t._lastError = err.message;
          out.destroy();
          src.destroy();
          reject(err);
        } else {
          resolve(value);
        }
      };
      t._inflight.add(out);
      out.on('response', (pres) => {
        readAll(pres, 1 << 16).then((buf) => {
          let data = {};
          try { data = JSON.parse(buf.toString('utf8')); } catch { /* ignore */ }
          if (pres.statusCode === 409 && data.stop) {
            finishTransfer(t, 'cancelled', `Cancelled by ${t.peerName}`);
            return finish(new Error(data.error || 'Cancelled by receiver'));
          }
          if (pres.statusCode !== 200) return finish(new Error(data.error || `${t.peerName} answered with HTTP ${pres.statusCode}`));
          if (data.already) {
            // The other computer already has this file (an earlier attempt finished after all).
            t.bytesDone += item.size - sent;
            sent = item.size;
          } else {
            if (sent !== item.size) return finish(new Error('Upload ended early'));
            if (data.sha256 !== hash.digest('hex')) return finish(new Error('Checksum mismatch: the file was damaged on the way'));
          }
          if (!t.itemDone[i]) { t.itemDone[i] = 1; t.filesDone++; markDirty(t); }
          t.lastActivity = Date.now();
          return finish(null, { ok: true });
        }, (e) => finish(e));
      });
      out.on('error', (e) => finish(e));
      pipeline(src, counter, out, (err) => { if (err) finish(err); });
    });
  }

  // Desktop app: read the files straight from disk, a few at a time, retrying hiccups.
  async function runDiskUploads(t) {
    let next = 0;
    let fatal = null;
    const worker = async () => {
      while (!fatal && t.status === 'active' && next < t.items.length) {
        const i = next++;
        if (t.itemDone[i]) continue;
        for (let attempt = 1; ; attempt++) {
          if (t.status !== 'active') return;
          try {
            const st = await fsp.stat(t._sources[i]).catch(() => null);
            if (!st) throw Object.assign(new Error('it was moved or deleted'), { permanent: true });
            if (st.size !== t.items[i].size) throw Object.assign(new Error('it changed after it was selected'), { permanent: true });
            await relayToPeer(t, i, fs.createReadStream(t._sources[i]));
            break;
          } catch (e) {
            if (t.status !== 'active') return;
            await probeRemote(t);
            if (t.status !== 'active') return;
            if (e.permanent || attempt >= 3) { fatal = `Couldn't send ${t.items[i].path}: ${e.message}`; return; }
            await sleep(700 * attempt);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_FILES, t.items.length) }, worker));
    if (t.status !== 'active') return;
    if (fatal) {
      finishTransfer(t, 'failed', fatal);
      notifyPeerCancel(t, t.session, t.token, { reason: 'failed', error: fatal });
      return;
    }
    await finishOutgoing(t);
  }

  async function finishOutgoing(t) {
    const r = await peerJson(t.peerHost, t.peerPort, 'POST', `/peer/done?session=${t.session}`, {}, { headers: { 'x-filehop-token': t.token } })
      .catch((e) => ({ status: 0, data: { error: e.message } }));
    if (t.status !== 'active') return;
    if (r.status === 200) finishTransfer(t, 'done');
    else finishTransfer(t, 'failed', r.data.error || `${t.peerName} didn't confirm the transfer`);
  }

  // Browser window: files arrive one HTTP upload at a time and are relayed to the receiver.
  async function apiSend(req, res) {
    const body = await readJson(req, 128 << 20);
    const peer = peers.get(body.peerId);
    if (!peer) throw httpError(404, 'That device is no longer available');
    const items = Array.isArray(body.items) ? body.items : null;
    const dirs = Array.isArray(body.dirs) ? body.dirs : [];
    if (!items) throw httpError(400, 'Invalid file list');
    if (items.length + dirs.length === 0) throw httpError(400, 'Nothing to send');
    for (const it of items) {
      if (!it || typeof it.path !== 'string' || !Number.isSafeInteger(it.size) || it.size < 0) throw httpError(400, 'Invalid file list');
    }
    if (dirs.some((d) => typeof d !== 'string')) throw httpError(400, 'Invalid folder list');
    const t = await createOutgoing(peer, items, dirs, null);
    return sendJson(res, 200, pubTransfer(t));
  }

  async function apiRelayFile(req, res, id, i) {
    const t = transfers.get(id);
    if (!t || t.direction !== 'out' || t._sources) return sendJson(res, 404, { error: 'Transfer not found' });
    if (t.status !== 'active') return sendJson(res, 409, { error: t.error || `Transfer ${t.status}` });
    const item = t.items[i];
    if (!item) return sendJson(res, 400, { error: 'Unknown file' });
    if (t.itemDone[i]) return sendJson(res, 200, { ok: true });
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) !== item.size) {
      return sendJson(res, 400, { error: `${item.path} changed since it was selected` });
    }
    t.lastActivity = Date.now();
    try {
      await relayToPeer(t, i, req);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      await probeRemote(t);
      return sendJson(res, 502, { error: e.message });
    }
  }

  // ---------------------------------------------------------------- local API (the window on this computer only)

  async function apiTransferAction(req, res, t, action) {
    switch (action) {
      case 'accept':
      case 'decline':
        if (t.direction !== 'in' || t.status !== 'incoming' || !t._decide) throw httpError(409, 'This request is no longer waiting for an answer');
        t._decide(action);
        return sendJson(res, 200, { ok: true });
      case 'cancel':
        if (t.direction === 'in' && t.status === 'incoming' && t._decide) { t._decide('decline'); return sendJson(res, 200, { ok: true }); }
        if (FINAL.has(t.status)) return sendJson(res, 200, pubTransfer(t));
        finishTransfer(t, 'cancelled', null);
        if (t.direction === 'out') notifyPeerCancel(t);
        return sendJson(res, 200, pubTransfer(t));
      case 'finish': {
        if (t.direction !== 'out' || t.status !== 'active' || t._sources) throw httpError(409, t.error || 'Transfer is not active');
        if (t.filesDone !== t.fileCount) throw httpError(409, `${t.fileCount - t.filesDone} file(s) were not sent`);
        await finishOutgoing(t);
        return sendJson(res, 200, pubTransfer(t));
      }
      case 'fail': {
        const b = await readJson(req, 16 << 10);
        if (t.direction !== 'out' || t.status !== 'active') return sendJson(res, 200, pubTransfer(t));
        const msg = String(b.error || t._lastError || 'Sending failed').slice(0, 500);
        finishTransfer(t, 'failed', msg);
        notifyPeerCancel(t, t.session, t.token, { reason: 'failed', error: t._lastError || msg });
        return sendJson(res, 200, pubTransfer(t));
      }
      case 'dismiss':
        if (!FINAL.has(t.status)) throw httpError(409, 'Cancel the transfer first');
        removeTransfer(t);
        return sendJson(res, 200, { ok: true });
      case 'open':
        if (t.direction !== 'in' || t.status !== 'done') throw httpError(409, 'Nothing to open yet');
        if (t._topPaths.length === 1 && fs.existsSync(t._topPaths[0])) revealPath(t._topPaths[0], true);
        else revealPath(t.saveDir, false);
        return sendJson(res, 200, { ok: true });
      default:
        throw httpError(404, 'Unknown action');
    }
  }

  function removeTransfer(t) {
    transfers.delete(t.id);
    if (t.session) sessions.delete(t.session);
    emit('transfer-removed', { id: t.id });
  }

  async function apiSettings(req, res) {
    const b = await readJson(req);
    if (b.name !== undefined) {
      const n = cleanName(b.name);
      if (!n) throw httpError(400, 'The device name can\'t be empty');
      config.name = n;
    }
    if (b.receiveDir !== undefined) {
      const raw = typeof b.receiveDir === 'string' ? b.receiveDir.trim() : '';
      if (!raw || !path.isAbsolute(raw)) throw httpError(400, 'Enter a full folder path, for example C:\\Users\\you\\Downloads\\FileHop');
      const dir = path.resolve(raw);
      const probe = path.join(dir, `.filehop-write-test-${process.pid}`);
      try {
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(probe, '');
        await fsp.unlink(probe);
      } catch (e) {
        throw httpError(400, `FileHop can't save files there: ${e.message}`);
      }
      config.receiveDir = dir;
    }
    if (b.theme !== undefined) {
      if (!THEMES.has(b.theme)) throw httpError(400, 'Theme must be system, light or dark');
      config.theme = b.theme;
    }
    saveConfig();
    emit('settings', settingsView());
    emit('me', meInfo());
    sendAnnouncement('announce');
    try { opts.onSettings?.(settingsView()); } catch { /* ignore */ }
    return sendJson(res, 200, settingsView());
  }

  async function apiAddPeer(req, res) {
    const b = await readJson(req);
    const a = parseAddress(b.address);
    if (!a) throw httpError(400, 'Enter an IP address like 192.168.1.20 (optionally with :port)');
    let r;
    try {
      r = await peerJson(a.host, a.port, 'GET', '/peer/hello', undefined, { timeout: 4000, headers: selfHeaders() });
    } catch {
      throw httpError(502, `Couldn't reach FileHop at ${a.key}. Check the address, that FileHop is open on that computer, and that its firewall allows FileHop.`);
    }
    if (r.status !== 200 || r.data.app !== 'filehop') throw httpError(502, `${a.key} answered, but it isn't FileHop`);
    if (r.data.id === config.id) throw httpError(400, 'That address is this computer');
    if (!config.manualPeers.includes(a.key)) { config.manualPeers.push(a.key); saveConfig(); }
    const p = upsertPeer({ ...r.data, host: a.host }, a.key);
    return sendJson(res, 200, p ? publicPeer(p) : {});
  }

  async function apiForgetPeer(req, res) {
    const b = await readJson(req);
    const p = peers.get(b.id);
    if (p && p.manualAddr) {
      config.manualPeers = config.manualPeers.filter((x) => x !== p.manualAddr);
      saveConfig();
      peers.delete(p.id);
      emit('peers', peerList());
    }
    return sendJson(res, 200, { ok: true });
  }

  async function handleApi(req, res, url) {
    const p = url.pathname;
    const m = req.method;
    if (m === 'GET' && p === '/api/state') return sendJson(res, 200, fullState());
    if (m === 'POST' && p === '/api/settings') return apiSettings(req, res);
    if (m === 'POST' && p === '/api/pick-folder') return sendJson(res, 200, await pickFolderNative(config.receiveDir));
    if (m === 'POST' && p === '/api/open-receive-dir') {
      await fsp.mkdir(config.receiveDir, { recursive: true });
      revealPath(config.receiveDir, false);
      return sendJson(res, 200, { ok: true });
    }
    if (m === 'POST' && p === '/api/peers/add') return apiAddPeer(req, res);
    if (m === 'POST' && p === '/api/peers/forget') return apiForgetPeer(req, res);
    if (m === 'POST' && p === '/api/send') return apiSend(req, res);
    if (m === 'POST' && p === '/api/transfers/clear') {
      for (const t of [...transfers.values()]) if (FINAL.has(t.status)) removeTransfer(t);
      return sendJson(res, 200, { ok: true });
    }
    let mm = p.match(/^\/api\/transfers\/([a-f0-9]{24})\/files\/(\d+)$/);
    if (mm && m === 'PUT') return apiRelayFile(req, res, mm[1], Number(mm[2]));
    mm = p.match(/^\/api\/transfers\/([a-f0-9]{24})(?:\/([a-z]+))?$/);
    if (mm) {
      const t = transfers.get(mm[1]);
      if (!t) throw httpError(404, 'Transfer not found');
      if (m === 'GET' && !mm[2]) {
        if (url.searchParams.has('probe')) await probeRemote(t);
        return sendJson(res, 200, pubTransfer(t));
      }
      if (m === 'POST' && mm[2]) return apiTransferAction(req, res, t, mm[2]);
    }
    throw httpError(404, 'Not found');
  }

  // ---------------------------------------------------------------- HTTP server

  async function handle(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/peer/')) return await handlePeer(req, res, url);

      // Everything else is the window: only this computer may use it, and only via a
      // localhost address (blocks DNS-rebinding tricks from web pages).
      if (!isLoopback(req.socket.remoteAddress) || !isLocalHostHeader(req.headers.host)) {
        return sendJson(res, 403, { error: 'FileHop\'s window can only be opened on this computer' });
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        // The theme goes into the page itself so it opens in the right colours, without a flash.
        const html = uiHtml.replace('__FILEHOP_TOKEN__', UI_TOKEN).replace('data-theme="system"', `data-theme="${config.theme}"`);
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-frame-options': 'DENY',
          'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
        });
        return res.end(html);
      }
      const devImg = req.method === 'GET' && url.pathname.match(/^\/devices\/((?:laptop|allinone|mini|studio|tower|desktop)-(?:silver|graphite))\.webp$/);
      if (devImg) {
        let img;
        try { img = await fsp.readFile(path.join(__dirname, 'devices', `${devImg[1]}.webp`)); } catch { return sendJson(res, 404, { error: 'Not found' }); }
        res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'max-age=86400', 'content-length': img.length });
        return res.end(img);
      }
      if (req.method === 'GET' && url.pathname === '/devices.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(devicesJs);
      }
      if (req.method === 'GET' && url.pathname === '/icon.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=3600' });
        return res.end(iconSvg);
      }
      if (url.pathname === '/api/events') {
        if (!safeEqual(url.searchParams.get('token') || '', UI_TOKEN)) return sendJson(res, 403, { error: 'Reload the window' });
        return openSse(req, res);
      }
      if (url.pathname.startsWith('/api/')) {
        if (!safeEqual(req.headers['x-filehop-token'], UI_TOKEN)) return sendJson(res, 403, { error: 'FileHop was restarted. Reload the window.' });
        return await handleApi(req, res, url);
      }
      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (!err.status) opts.log(`Unexpected error: ${err.stack || err}`);
      if (!res.headersSent && !res.destroyed) sendJson(res, err.status || 500, { error: err.message || 'Something went wrong' });
      else res.destroy();
    }
  }

  const server = http.createServer({ requestTimeout: 0, headersTimeout: 60_000, keepAliveTimeout: 30_000 }, handle);
  server.timeout = 0;

  function listenOn(port) {
    return new Promise((resolve, reject) => {
      const onError = (e) => { server.off('listening', onListening); reject(e); };
      const onListening = () => { server.off('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      if (opts.bind) server.listen(port, opts.bind); else server.listen(port);
    });
  }

  async function listenWithFallback(start) {
    for (let port = start; port < Math.min(start + 20, 65536); port++) {
      try {
        await listenOn(port);
        return port;
      } catch (e) {
        if (e.code !== 'EADDRINUSE') throw e;
        const other = await peerJson('127.0.0.1', port, 'GET', '/peer/hello', undefined, { timeout: 1500 }).then((r) => r.data, () => null);
        if (other && other.app === 'filehop' && other.id === config.id) {
          throw Object.assign(new Error('FileHop is already running on this computer'), { code: 'ALREADY_RUNNING', port });
        }
      }
    }
    throw new Error(`No free port between ${start} and ${start + 19}`);
  }

  // ---------------------------------------------------------------- housekeeping

  function checkIdleTransfers() {
    const now = Date.now();
    for (const t of transfers.values()) {
      if (t.status !== 'active' || t._inflight.size > 0 || now - t.lastActivity < IDLE_TIMEOUT_MS) continue;
      if (t.direction === 'in') {
        if (t._files.every((f) => f.done)) finalizeIncoming(t);
        else if (!t._files.some((f) => f.writing)) finishTransfer(t, 'failed', `${t.peerName} stopped sending`);
      } else {
        const msg = t._sources ? 'Sending stalled' : 'Sending stopped because the FileHop window was closed';
        finishTransfer(t, 'failed', msg);
        notifyPeerCancel(t, t.session, t.token, { reason: 'failed', error: msg });
      }
    }
  }

  let started = false;
  async function start() {
    if (started) return api;
    saveConfig();
    uiHtml = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
    iconSvg = fs.readFileSync(path.join(__dirname, 'icon.svg'), 'utf8');
    devicesJs = fs.readFileSync(path.join(__dirname, 'devices.js'), 'utf8');
    actualPort = await listenWithFallback(opts.port);
    startDiscovery();
    // Work out what kind of computer this is (takes a moment), then tell the others straight away.
    detectDevice().then((d) => { device = d; emit('me', meInfo()); sendAnnouncement('announce'); });
    timers.push(
      setInterval(() => { for (const t of transfers.values()) if (t._dirty) updateTransfer(t); }, 250),
      setInterval(prunePeers, 2000),
      setInterval(pollManualPeers, 5000),
      setInterval(checkIdleTransfers, 5000),
    );
    pollManualPeers();
    started = true;
    return api;
  }

  async function stop() {
    for (const t of timers) clearInterval(t);
    for (const t of transfers.values()) for (const r of t._inflight) { try { r.destroy(); } catch { /* ignore */ } }
    for (const res of sseClients) res.end();
    sseClients.clear();
    try { udp?.close(); } catch { /* ignore */ }
    jsonAgent.destroy();
    fileAgent.destroy();
    await new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); });
  }

  const api = {
    start,
    stop,
    get port() { return actualPort; },
    get url() { return `http://127.0.0.1:${actualPort}/`; },
    get id() { return config.id; },
    get token() { return UI_TOKEN; },
    info: meInfo,
    settings: settingsView,
    state: fullState,
    /** Send files/folders on this computer (absolute paths) to a peer. Resolves when the peer has answered. */
    async sendPaths(peerId, paths) {
      if (!Array.isArray(paths) || !paths.length) throw httpError(400, 'Nothing to send');
      const peer = peers.get(peerId);
      if (!peer) throw httpError(404, 'That device is no longer available');
      const scan = await collectPaths(paths);
      if (!scan.items.length && !scan.dirs.length) throw httpError(400, 'Nothing to send: those folders are empty');
      const t = await createOutgoing(peer, scan.items.map((x) => ({ path: x.rel, size: x.size })), scan.dirs, scan.items.map((x) => x.abs));
      return pubTransfer(t);
    },
    /** Summarise files/folders for display before sending. */
    async scanPaths(paths) {
      const scan = await collectPaths(paths);
      return { groups: scan.groups, skipped: scan.skipped };
    },
    /** True while anything is being sent, received or waiting for an answer. */
    isBusy() {
      return [...transfers.values()].some((t) => t.status === 'active' || t.status === 'waiting' || t.status === 'incoming');
    },
  };
  return api;
}

module.exports = { createFileHop, defaultDataDir, localAddresses, detectDevice, cleanDevice, VERSION, DEFAULT_PORT, APP_NAME };
