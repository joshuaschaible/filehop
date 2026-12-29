#!/usr/bin/env node
// FileHop without the desktop app: runs in a terminal and opens its window in your web browser.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createFileHop, localAddresses, VERSION, DEFAULT_PORT } = require('./core');

const USAGE = `FileHop ${VERSION}: send files and folders between computers on your network.

Usage: node src/cli.js [options]
  --port <n>        TCP port to listen on (default ${DEFAULT_PORT})
  --name <text>     Name other computers see for this one (saved for next time)
  --data-dir <dir>  Where settings are stored
  --bind <addr>     Only listen on this address (default: all network interfaces)
  --no-open         Don't open the window on start
`;

function parseArgs(argv) {
  const out = { port: DEFAULT_PORT, name: undefined, dataDir: undefined, bind: undefined, open: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) { console.error(`Missing value for ${a}`); process.exit(2); }
      return argv[++i];
    };
    if (a === '--port') out.port = Number(val());
    else if (a === '--name') out.name = val();
    else if (a === '--data-dir') out.dataDir = val();
    else if (a === '--bind') out.bind = val();
    else if (a === '--no-open') out.open = false;
    else if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    else { console.error(`Unknown option: ${a}\n\n${USAGE}`); process.exit(2); }
  }
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) {
    console.error('--port must be a number between 1 and 65535');
    process.exit(2);
  }
  return out;
}

function spawnDetached(cmd, argv, opts = {}) {
  try {
    const child = spawn(cmd, argv, { detached: true, stdio: 'ignore', ...opts });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

function openWindow(url) {
  if (process.platform === 'win32') {
    // Edge's app mode gives a clean window without tabs or an address bar.
    for (const root of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean)) {
      const edge = path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
      if (fs.existsSync(edge) && spawnDetached(edge, [`--app=${url}`, '--window-size=1180,820'])) return;
    }
    spawnDetached('cmd.exe', ['/d', '/c', 'start', '""', url], { windowsVerbatimArguments: true, windowsHide: true });
  } else if (process.platform === 'darwin') {
    spawnDetached('open', [url]);
  } else {
    spawnDetached('xdg-open', [url]);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const core = createFileHop({
    port: args.port,
    name: args.name,
    dataDir: args.dataDir,
    bind: args.bind,
    // Nobody has the window open when a request arrives: open it so someone can answer.
    onAttention: (_t, windowOpen) => { if (!windowOpen && args.open) openWindow(core.url); },
    log: (msg) => console.warn(`  ${msg}`),
  });
  try {
    await core.start();
  } catch (e) {
    if (e.code === 'ALREADY_RUNNING') {
      console.log('FileHop is already running. Opening its window.');
      if (args.open) openWindow(`http://127.0.0.1:${e.port}/`);
      return;
    }
    throw e;
  }
  const me = core.info();
  const settings = core.settings();
  const line = `  ${'-'.repeat(58)}`;
  const addrs = localAddresses();
  console.log('');
  console.log(`  FileHop ${VERSION} is running`);
  console.log(line);
  console.log(`  This computer : ${me.name}`);
  console.log(`  Address       : ${addrs.length ? addrs.slice(0, 3).map((a) => `${a}:${me.port}`).join(', ') : '(no network found)'}`);
  console.log(`  Saving to     : ${settings.receiveDir}`);
  console.log(`  App window    : ${core.url}`);
  console.log(line);
  console.log('  Keep this running while you use FileHop. Press Ctrl+C to quit.');
  console.log('');
  if (args.open) openWindow(core.url);
}

process.on('uncaughtException', (err) => console.error('Unexpected error:', err));
process.on('unhandledRejection', (err) => console.error('Unexpected error:', err));
process.on('SIGINT', () => process.exit(0));

main().catch((err) => {
  console.error(`\n  FileHop couldn't start: ${err.message}\n`);
  process.exit(1);
});
