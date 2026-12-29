// Renders src/icon.svg (the one icon source, also shown inside the app) into the PNGs the app and installers use (needs Microsoft Edge or Chrome).
//   build/icon.png      1024px, full tile: Windows and Linux app icon, window icon
//   build/icon-mac.png  1024px, tile inset to 824px as macOS icons expect
// Usage: node build/render-icons.js [--preview out.png]
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const svg = fs.readFileSync(path.join(__dirname, '..', 'src', 'icon.svg'), 'utf8');
const browser = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));
if (!browser) throw new Error('Needs Microsoft Edge or Google Chrome to render the icon');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'filehop-icon-'));
function shot(html, out, w, h) {
  const page = path.join(tmp, `${path.basename(out)}.html`);
  fs.writeFileSync(page, `<!doctype html><html><body style="margin:0;background:transparent">${html}</body></html>`);
  execFileSync(browser, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--default-background-color=00000000',
    `--window-size=${w},${h}`, `--user-data-dir=${path.join(tmp, 'profile')}`, `--screenshot=${out}`, `file:///${page.replace(/\\/g, '/')}`],
  { stdio: 'ignore' });
}
const sized = (px) => svg.replace('<svg ', `<svg width="${px}" height="${px}" `);

const previewIdx = process.argv.indexOf('--preview');
if (previewIdx > 0) {
  // Several sizes on light and dark backgrounds, to judge how it reads small.
  const row = (bg) => `<div style="display:flex;gap:28px;align-items:center;padding:28px;background:${bg}">${[256, 128, 64, 32, 16].map(sized).join('')}</div>`;
  shot(`${row('#f3f4f7')}${row('#16181d')}`, path.resolve(process.argv[previewIdx + 1]), 700, 650);
} else {
  shot(sized(1024), path.join(__dirname, 'icon.png'), 1024, 1024);
  const inner = svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  shot(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><g transform="translate(100 100) scale(0.8047)">${inner}</g></svg>`,
    path.join(__dirname, 'icon-mac.png'), 1024, 1024);
  console.log('wrote build/icon.png and build/icon-mac.png');
}
fs.rmSync(tmp, { recursive: true, force: true });
