// FileHop's own updater for macOS.
//
// macOS only lets an app update itself through Apple's mechanism if it is signed with a paid Developer ID
// certificate. FileHop isn't, so it updates itself instead:
//   1. read latest-mac.yml from GitHub Releases and compare versions;
//   2. download the zip for this Mac's chip and check its SHA-512 against the published one;
//   3. unpack it with ditto and confirm it is FileHop, at that version, with an intact signature;
//   4. when FileHop quits (or "Restart now"), a small detached shell script waits for it to exit,
//      swaps the new app in place of the old one (keeping the old one until the swap succeeds) and,
//      for a restart, opens it again.
// Files fetched by the app itself (not a browser) carry no quarantine flag, so macOS opens the new
// version without the "downloaded from the internet" warning.
'use strict';

const { app, net } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');

const BUNDLE_ID = 'com.filehop.app';

function run(cmd, args, timeout = 120_000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${String(stderr || err.message).trim().split('\n')[0]}`));
      else resolve(String(stdout).trim());
    });
  });
}

// The few fields of electron-builder's latest-mac.yml that we need.
function parseLatestYml(text) {
  const unquote = (s) => s.trim().replace(/^['"]|['"]$/g, '');
  const version = unquote((text.match(/^version:\s*(.+)$/m) || [])[1] || '');
  const files = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    let m;
    if ((m = line.match(/^\s*-\s*url:\s*(.+)$/))) { cur = { url: unquote(m[1]) }; files.push(cur); }
    else if (cur && (m = line.match(/^\s+sha512:\s*(.+)$/))) cur.sha512 = unquote(m[1]);
    else if (cur && (m = line.match(/^\s+size:\s*(\d+)/))) cur.size = Number(m[1]);
    else if (/^\S/.test(line)) cur = null;
  }
  return { version, files };
}

function isNewer(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

class MacUpdater {
  /**
   * @param {object} o
   * @param {string} o.releases   e.g. https://github.com/owner/repo/releases
   * @param {(state: object) => void} o.onState  update banner state, same shape as the other updater
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ releases, onState, log }) {
    this.releases = releases.replace(/\/$/, '');
    this.onState = onState;
    this.log = log || (() => {});
    this.busy = false;
    this.ready = null;      // { app: path to the unpacked new FileHop.app, version, staging }
    this.installing = false;
  }

  bundlePath() { return path.resolve(process.execPath, '..', '..', '..'); }

  // Whether this copy can replace itself where it is.
  canUpdate() {
    const bundle = this.bundlePath();
    if (!bundle.endsWith('.app')) return { ok: false, reason: 'not running from an app bundle' };
    if (bundle.includes('/AppTranslocation/')) return { ok: false, reason: 'move FileHop to Applications to get automatic updates' };
    if (bundle.startsWith('/Volumes/')) return { ok: false, reason: 'copy FileHop to Applications to get automatic updates' };
    try {
      fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
      fs.accessSync(bundle, fs.constants.W_OK);
    } catch {
      return { ok: false, reason: 'FileHop can\'t write to the folder it is in' };
    }
    return { ok: true };
  }

  async check() {
    if (this.busy || this.ready || this.installing) return;
    this.busy = true;
    try {
      this.onState({ state: 'checking', error: null });
      const res = await net.fetch(`${this.releases}/latest/download/latest-mac.yml`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`Couldn't read the latest release (HTTP ${res.status})`);
      const info = parseLatestYml(await res.text());
      this.log(`latest ${info.version}, running ${app.getVersion()}`);
      if (!info.version || !isNewer(info.version, app.getVersion())) { this.onState({ state: 'current' }); return; }

      const can = this.canUpdate();
      if (!can.ok) {
        this.log(`can't update in place: ${can.reason}`);
        this.onState({ state: 'available', version: info.version, manual: true, reason: can.reason });
        return;
      }
      const zips = info.files.filter((f) => f.url.endsWith('.zip'));
      const file = zips.find((f) => f.url.includes(`-${process.arch}.`)) || zips.find((f) => !/arm64|x64/.test(f.url)) || null;
      if (!file || !file.sha512) throw new Error(`No download for this Mac (${process.arch}) in the latest release`);
      await this.download(info.version, file);
    } catch (err) {
      this.log(`error: ${err.stack || err}`);
      this.onState({ state: 'error', error: String(err.message || err).slice(0, 200) });
    } finally {
      this.busy = false;
    }
  }

  async download(version, file) {
    const staging = await fsp.mkdtemp(path.join(os.tmpdir(), 'filehop-update-'));
    const zip = path.join(staging, 'update.zip');
    const url = `${this.releases}/download/v${version}/${encodeURIComponent(file.url)}`;
    this.log(`downloading ${url}`);
    this.onState({ state: 'downloading', version, percent: 0, manual: false });

    const res = await net.fetch(url, { cache: 'no-store' });
    if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
    const total = Number(res.headers.get('content-length')) || file.size || 0;
    const hash = crypto.createHash('sha512');
    const out = fs.createWriteStream(zip);
    let got = 0;
    let lastPct = -1;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      got += value.length;
      if (!out.write(value)) await new Promise((r) => out.once('drain', r));
      const pct = total ? Math.floor((got / total) * 100) : 0;
      if (pct !== lastPct) { lastPct = pct; this.onState({ state: 'downloading', version, percent: pct }); }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    if (hash.digest('base64') !== file.sha512) throw new Error('The download didn\'t match the published checksum');

    const unpacked = path.join(staging, 'app');
    await run('/usr/bin/ditto', ['-x', '-k', zip, unpacked]);
    await fsp.rm(zip, { force: true });
    const name = (await fsp.readdir(unpacked)).find((n) => n.endsWith('.app'));
    if (!name) throw new Error('The download didn\'t contain an app');
    const newApp = path.join(unpacked, name);
    const plist = path.join(newApp, 'Contents', 'Info.plist');
    const id = await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', plist]);
    const ver = await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plist]);
    if (id !== BUNDLE_ID) throw new Error(`The download isn't FileHop (${id})`);
    if (ver !== version) throw new Error(`The download is version ${ver}, expected ${version}`);
    await run('/usr/bin/codesign', ['--verify', '--deep', newApp]);
    await run('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', newApp]).catch(() => {});

    this.ready = { app: newApp, version, staging };
    this.log(`ready to install ${version}`);
    this.onState({ state: 'downloaded', version });
  }

  // Swap the new version in once this process has exited. Returns true if the swap was started.
  install({ relaunch }) {
    if (!this.ready || this.installing) return false;
    this.installing = true;
    const script = path.join(this.ready.staging, 'install.sh');
    fs.writeFileSync(script, [
      '#!/bin/sh',
      '# FileHop update: wait for FileHop to quit, put the new version in place, optionally reopen it.',
      'pid="$1"; old="$2"; new="$3"; relaunch="$4"; staging="$5"',
      'i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 600 ]; do sleep 0.2; i=$((i+1)); done',
      'backup="$old.previous"',
      'rm -rf "$backup"',
      'if mv "$old" "$backup"; then',
      '  if mv "$new" "$old"; then rm -rf "$backup"; else mv "$backup" "$old"; fi',
      'fi',
      'rm -rf "$staging"',
      'if [ "$relaunch" = "1" ]; then open "$old"; fi',
      '',
    ].join('\n'), { mode: 0o755 });
    const child = spawn('/bin/sh', [script, String(process.pid), this.bundlePath(), this.ready.app, relaunch ? '1' : '0', this.ready.staging],
      { detached: true, stdio: 'ignore' });
    child.unref();
    this.log(`installing ${this.ready.version} (relaunch: ${relaunch})`);
    return true;
  }
}

module.exports = { MacUpdater, parseLatestYml, isNewer };
