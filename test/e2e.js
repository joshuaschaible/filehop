// End-to-end tests: several FileHop "devices" running on this machine (loopback only), talking to
// each other exactly as they would across a network. Run with `npm test`.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createFileHop } = require('../src/core');

const ROOT = path.join(os.tmpdir(), `filehop-test-${process.pid}`);
const BIG_MB = Number(process.env.BIG_MB || 120);
const logs = [];
let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ helpers

function request(port, method, p, { token, json, body, headers = {}, host } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (token) h['x-filehop-token'] = token;
    if (host) h.host = host;
    let payload = null;
    if (json !== undefined) { payload = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; h['content-length'] = payload.length; }
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = text;
        try { data = JSON.parse(text); } catch { /* html */ }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    req.end(body || payload);
  });
}

// What the browser window does: upload one file to the local FileHop, which relays it on.
function putFile(dev, id, i, file) {
  return new Promise((resolve, reject) => {
    const size = fs.statSync(file).size;
    const req = http.request({ host: '127.0.0.1', port: dev.port, method: 'PUT', path: `/api/transfers/${id}/files/${i}`, agent: false,
      headers: { 'x-filehop-token': dev.token, 'content-length': size, host: `127.0.0.1:${dev.port}` } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
    });
    req.on('error', reject);
    fs.createReadStream(file).pipe(req);
  });
}

class Device {
  constructor(name, port, dport, allDports) {
    Object.assign(this, { name, port, dport });
    this.others = allDports.filter((p) => p !== dport);
    this.data = path.join(ROOT, `data-${name}`);
    this.recv = path.join(ROOT, `recv-${name}`);
  }
  async start() {
    await fsp.mkdir(this.data, { recursive: true });
    await fsp.writeFile(path.join(this.data, 'config.json'), JSON.stringify({ name: `Test ${this.name}`, receiveDir: this.recv }));
    this.core = createFileHop({
      port: this.port,
      bind: '127.0.0.1',
      dataDir: this.data,
      discoveryPort: this.dport,
      discoveryTargets: this.others.map((p) => `127.0.0.1:${p}`).join(','),
      log: (m) => logs.push(`[${this.name}] ${m}`),
    });
    await this.core.start();
    this.port = this.core.port;
    this.token = this.core.token;
    this.id = this.core.id;
  }
  api(method, p, json) { return request(this.port, method, p, { token: this.token, json, host: `127.0.0.1:${this.port}` }); }
  state() { return this.core.state(); }
  stop() { return this.core.stop(); }
}

async function makeTree(dir, spec) {
  for (const [rel, content] of Object.entries(spec)) {
    const full = path.join(dir, ...rel.split('/'));
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, typeof content === 'number' ? crypto.randomBytes(content) : content);
  }
}

async function makeBig(file, mb, seed) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const out = fs.createWriteStream(file);
  const chunk = crypto.randomBytes(1 << 20);
  for (let k = 0; k < mb; k++) {
    chunk[0] = k & 255;
    chunk[1] = seed & 255;
    if (!out.write(Buffer.from(chunk))) await new Promise((r) => out.once('drain', r));
  }
  await new Promise((r) => out.end(r));
}

async function sha(file) {
  const h = crypto.createHash('sha256');
  for await (const c of fs.createReadStream(file)) h.update(c);
  return h.digest('hex');
}

// Every file under `srcDir` exists under `destDir` with identical content.
async function sameTree(srcDir, destDir) {
  const bad = [];
  async function walk(rel) {
    for (const e of await fsp.readdir(path.join(srcDir, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) {
        if (!fs.existsSync(path.join(destDir, r))) bad.push(`${r}/ missing`);
        else await walk(r);
      } else if (!['.ds_store', 'thumbs.db'].includes(e.name.toLowerCase())) {
        const d = path.join(destDir, r);
        if (!fs.existsSync(d)) bad.push(`${r} missing`);
        else if ((await sha(path.join(srcDir, r))) !== (await sha(d))) bad.push(`${r} differs`);
      }
    }
  }
  await walk('');
  return bad;
}

async function listTree(dir) {
  const out = [];
  async function walk(d, rel) {
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out.push(`${r}/`); await walk(path.join(d, e.name), r); } else out.push(r);
    }
  }
  if (fs.existsSync(dir)) await walk(dir, '');
  return out.sort();
}

async function waitFor(fn, ms = 5000, every = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

// Accept every incoming request on these devices until stopped.
function autoAccept(devices) {
  let on = true;
  const seen = new Set();
  (async () => {
    while (on) {
      for (const d of devices) {
        for (const t of d.state().transfers) {
          if (t.status === 'incoming' && !seen.has(t.id)) { seen.add(t.id); d.api('POST', `/api/transfers/${t.id}/accept`, {}); }
        }
      }
      await sleep(30);
    }
  })();
  return () => { on = false; };
}

async function waitDone(dev, id, ms = 120_000) {
  const t = await waitFor(() => {
    const x = dev.state().transfers.find((y) => y.id === id);
    return x && ['done', 'failed', 'declined', 'expired', 'cancelled'].includes(x.status) ? x : null;
  }, ms, 100);
  return t || { status: 'timeout' };
}

// Browser-window style send: offer via the API, then upload each file through the local FileHop.
async function sendViaWindow(a, b, items, dirs, { answer = 'accept', onActive } = {}) {
  const sendP = a.api('POST', '/api/send', {
    peerId: b.id,
    items: items.map((x) => ({ path: x.rel, size: fs.statSync(x.file).size })),
    dirs,
  });
  let incoming = null;
  if (answer) {
    incoming = await waitFor(() => b.state().transfers.find((t) => t.status === 'incoming'));
    if (!incoming) throw new Error('offer never arrived');
    await b.api('POST', `/api/transfers/${incoming.id}/${answer}`, {});
  }
  const t = (await sendP).data;
  if (t.status !== 'active') return { t, tid: t.id, incomingId: incoming && incoming.id };
  if (onActive) await onActive(t, incoming && incoming.id);
  let next = 0;
  const results = [];
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await putFile(a, t.id, i, items[i].file).catch((e) => ({ status: 0, data: { error: e.message } }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker));
  const fin = await a.api('POST', `/api/transfers/${t.id}/finish`, {});
  return { t: fin.data, tid: t.id, results, incomingId: incoming && incoming.id };
}

// ------------------------------------------------------------ tests

async function main() {
  await fsp.rm(ROOT, { recursive: true, force: true });
  await fsp.mkdir(ROOT, { recursive: true });
  const DPORTS = [48831, 48832, 48833];
  const A = new Device('A', 48800, DPORTS[0], DPORTS);
  const B = new Device('B', 48801, DPORTS[1], DPORTS);
  const C = new Device('C', 48802, DPORTS[2], DPORTS);
  await A.start(); await B.start(); await C.start();
  const all = [A, B, C];

  try {
    // ---------- discovery
    const seen = await waitFor(() => all.every((d) => all.filter((o) => o !== d).every((o) => d.state().peers.some((p) => p.id === o.id))), 8000);
    ok(seen, 'all three devices discover each other via UDP announcements');
    const peerB = A.state().peers.find((p) => p.id === B.id);
    ok(peerB && peerB.name === 'Test B' && peerB.port === B.port, 'discovered device has the right name and port');
    const KINDS = ['laptop', 'allinone', 'mini', 'studio', 'tower', 'desktop'];
    const shared = await waitFor(() => {
      const p = B.state().peers.find((x) => x.id === A.id);
      return p && p.device && KINDS.includes(p.device.kind) ? p.device : null;
    }, 30000, 100);
    ok(shared, `each computer tells the others what kind of machine it is (${JSON.stringify(shared)})`);
    const { cleanDevice } = require('../src/core');
    const odd = cleanDevice({ kind: 'laptop', model: 'x'.repeat(200), apple: 'yes' });
    ok(cleanDevice({ kind: 'spaceship' }) === null && cleanDevice('laptop') === null && odd.model.length <= 48 && odd.apple === false,
      'device info from another computer is checked before it is used');

    // ---------- source content
    const SRC = path.join(ROOT, 'src');
    const tree = {
      'Project/readme.txt': 'hello from FileHop\n',
      'Project/src/main.js': 5_000,
      'Project/src/lib/deep/nested/util.js': 70_000,
      'Project/assets/photo.jpg': 2_500_000,
      'Project/Résumé – final.txt': 'unicode ✓',
      'Project/日本語のファイル.txt': 'こんにちは',
      'Project/empty.bin': Buffer.alloc(0),
      'Project/.DS_Store': 'junk',
    };
    for (let k = 0; k < 150; k++) tree[`Project/many/small-${String(k).padStart(3, '0')}.txt`] = 100 + k;
    await makeTree(SRC, tree);
    await fsp.mkdir(path.join(SRC, 'Project', 'empty-folder'), { recursive: true });
    const items = Object.keys(tree).filter((k) => !k.endsWith('.DS_Store')).map((rel) => ({ rel, file: path.join(SRC, ...rel.split('/')) }));

    // ================================================================ window (browser) mode

    let t0 = Date.now();
    let r = await sendViaWindow(A, B, items, ['Project/empty-folder', 'Project/src/also-empty']);
    ok(r.results.every((x) => x.status === 200), `[window] all ${items.length} file uploads succeeded (${Date.now() - t0} ms)`);
    ok(r.t.status === 'done', `[window] sender reports done (status=${r.t.status} ${r.t.error || ''})`);
    let bt = await waitDone(B, r.incomingId);
    ok(bt.status === 'done' && bt.filesDone === items.length, '[window] receiver reports done with every file');
    let bad = 0;
    for (const it of items) {
      const dest = path.join(B.recv, ...it.rel.split('/'));
      if (!fs.existsSync(dest) || (await sha(dest)) !== (await sha(it.file))) { bad++; console.log('   mismatch:', it.rel); }
    }
    ok(bad === 0, '[window] every received file is byte-identical (sha256) with the same folder structure');
    ok(fs.existsSync(path.join(B.recv, 'Project', 'empty-folder')) && fs.existsSync(path.join(B.recv, 'Project', 'src', 'also-empty')), '[window] empty folders are recreated');
    ok((await listTree(B.recv)).every((f) => !f.endsWith('.filehop-part')), '[window] no .filehop-part temp files left behind');

    r = await sendViaWindow(A, B, items.slice(0, 3), []);
    ok(r.t.status === 'done' && fs.existsSync(path.join(B.recv, 'Project (1)', 'readme.txt')), '[window] a folder that already exists arrives as "Project (1)", nothing overwritten');

    const one = path.join(SRC, 'Project', 'readme.txt');
    r = await sendViaWindow(B, A, [{ rel: 'readme.txt', file: one }], []);
    ok(r.t.status === 'done' && fs.readFileSync(path.join(A.recv, 'readme.txt'), 'utf8') === 'hello from FileHop\n', '[window] sending works in the other direction (B -> A)');
    r = await sendViaWindow(B, A, [{ rel: 'readme.txt', file: one }], []);
    ok(r.t.status === 'done' && fs.existsSync(path.join(A.recv, 'readme (1).txt')), '[window] a second file with the same name becomes "readme (1).txt"');

    r = await sendViaWindow(A, B, [{ rel: 'readme.txt', file: one }], [], { answer: 'decline' });
    ok(r.t.status === 'declined' && !fs.existsSync(path.join(B.recv, 'readme.txt')), '[window] declining is reported to the sender and writes nothing');

    {
      const sendP = A.api('POST', '/api/send', { peerId: B.id, items: [{ path: 'x.txt', size: 3 }], dirs: [] });
      const inc = await waitFor(() => B.state().transfers.find((t) => t.status === 'incoming'));
      const out = A.state().transfers.find((t) => t.status === 'waiting');
      await A.api('POST', `/api/transfers/${out.id}/cancel`, {});
      const res = await sendP;
      const after = await waitDone(B, inc.id, 3000);
      ok(res.data.status === 'cancelled' && after.status === 'cancelled', '[window] cancelling while waiting withdraws the request on the receiver too');
    }

    const big = path.join(ROOT, 'big', 'big.bin');
    await makeBig(big, BIG_MB, 1);
    t0 = Date.now();
    r = await sendViaWindow(A, B, [{ rel: 'Big Video.mkv', file: big }], []);
    let secs = (Date.now() - t0) / 1000;
    ok(r.t.status === 'done' && (await sha(path.join(B.recv, 'Big Video.mkv'))) === (await sha(big)), `[window] ${BIG_MB} MB file arrives intact (${(BIG_MB / secs).toFixed(0)} MB/s over loopback)`);

    {
      const res = await sendViaWindow(A, B, [{ rel: 'cancel-me.bin', file: big }], [], {
        onActive: async (_t, incomingId) => { setTimeout(() => B.api('POST', `/api/transfers/${incomingId}/cancel`, {}), 100); },
      });
      const sb = await waitDone(B, res.incomingId, 5000);
      const sa = await waitDone(A, res.tid, 5000);
      ok(sb.status === 'cancelled' && (sa.status === 'cancelled' || sa.status === 'failed'), `[window] receiver can cancel mid-transfer and the sender sees it (${sa.status}: ${sa.error})`);
      await sleep(200);
      ok(!fs.existsSync(path.join(B.recv, 'cancel-me.bin')) && !fs.existsSync(path.join(B.recv, 'cancel-me.bin.filehop-part')), '[window] no partial file after a cancel');
    }

    // ================================================================ desktop (from disk) mode

    {
      const stop = autoAccept([B]);
      const res = await A.core.sendPaths(B.id, [path.join(SRC, 'Project')]);
      ok(res.status === 'active' && res.fromDisk, '[disk] sending a folder by path is accepted');
      const sa = await waitDone(A, res.id);
      stop();
      const dest = path.join(B.recv, 'Project (2)');
      const diff = await sameTree(path.join(SRC, 'Project'), dest);
      ok(sa.status === 'done' && diff.length === 0, `[disk] folder sent from disk arrives complete and identical (${sa.status}${diff.length ? `; ${diff.slice(0, 3).join(', ')}` : ''})`);
      ok(!fs.existsSync(path.join(dest, '.DS_Store')), '[disk] system junk files (.DS_Store, Thumbs.db) are skipped');
      ok(fs.existsSync(path.join(dest, 'empty-folder')), '[disk] empty folders on disk are recreated');
    }
    {
      const scan = await A.core.scanPaths([path.join(SRC, 'Project'), path.join(SRC, 'Project', 'readme.txt'), path.join(ROOT, 'big')]);
      ok(scan.groups.length === 3 && scan.groups[0].files === items.length && scan.groups[2].isDir, `[disk] preview counts files correctly (${scan.groups.map((g) => `${g.name}:${g.files}`).join(', ')})`);
      await fsp.mkdir(path.join(ROOT, 'other', 'Project'), { recursive: true });
      await fsp.writeFile(path.join(ROOT, 'other', 'Project', 'x.txt'), 'x');
      const dup = await A.core.scanPaths([path.join(SRC, 'Project'), path.join(ROOT, 'other', 'Project')]);
      ok(dup.groups[1].name === 'Project (2)', 'two folders with the same name are kept apart ("Project" and "Project (2)")');
    }

    // ================================================================ several devices at once

    // Every device sends to every other device at the same moment, mixing both sending modes.
    {
      const bigA = path.join(ROOT, 'm', 'a.bin'); await makeBig(bigA, 60, 2);
      const bigB = path.join(ROOT, 'm', 'b.bin'); await makeBig(bigB, 60, 3);
      const bigC = path.join(ROOT, 'm', 'c.bin'); await makeBig(bigC, 60, 4);
      const photos = path.join(ROOT, 'm', 'Photos');
      await makeTree(photos, Object.fromEntries(Array.from({ length: 40 }, (_, k) => [`img-${k}.jpg`, 200_000 + k])));
      for (const d of all) await fsp.rm(d.recv, { recursive: true, force: true });

      const stop = autoAccept(all);
      t0 = Date.now();
      const runs = await Promise.all([
        A.core.sendPaths(B.id, [path.join(SRC, 'Project')]).then((t) => ({ from: A, t })),
        A.core.sendPaths(C.id, [bigA]).then((t) => ({ from: A, t })),
        B.core.sendPaths(A.id, [bigB]).then((t) => ({ from: B, t })),
        B.core.sendPaths(C.id, [photos]).then((t) => ({ from: B, t })),
        C.core.sendPaths(A.id, [photos]).then((t) => ({ from: C, t })),
        sendViaWindow(C, B, [{ rel: 'c.bin', file: bigC }], [], { answer: null }).then((x) => ({ from: C, t: x.t })),
      ]);
      const results = await Promise.all(runs.map(({ from, t }) => waitDone(from, t.id)));
      stop();
      secs = (Date.now() - t0) / 1000;
      ok(results.every((x) => x.status === 'done'), `6 transfers between 3 devices in every direction at once all finish (${results.map((x) => x.status).join(', ')}; ${secs.toFixed(1)} s)`);
      const checks = [
        ['A -> B folder', await sameTree(path.join(SRC, 'Project'), path.join(B.recv, 'Project'))],
        ['A -> C file', (await sha(path.join(C.recv, 'a.bin')).catch(() => '')) === (await sha(bigA)) ? [] : ['a.bin']],
        ['B -> A file', (await sha(path.join(A.recv, 'b.bin')).catch(() => '')) === (await sha(bigB)) ? [] : ['b.bin']],
        ['B -> C folder', await sameTree(photos, path.join(C.recv, 'Photos'))],
        ['C -> A folder', await sameTree(photos, path.join(A.recv, 'Photos'))],
        ['C -> B file (window)', (await sha(path.join(B.recv, 'c.bin')).catch(() => '')) === (await sha(bigC)) ? [] : ['c.bin']],
      ];
      const broken = checks.filter(([, d]) => d.length).map(([n, d]) => `${n}: ${d.slice(0, 2).join(', ')}`);
      ok(broken.length === 0, `every one of them arrived byte-identical${broken.length ? ` (problems: ${broken.join('; ')})` : ''}`);
    }

    // One device sends different files to several devices at the same time (two of them to the same device).
    {
      const set = async (name, n, seed) => {
        const dir = path.join(ROOT, 'sets', name);
        await makeTree(dir, Object.fromEntries(Array.from({ length: n }, (_, k) => [`f-${seed}-${k}.dat`, 50_000 + seed * 1000 + k])));
        return dir;
      };
      const s1 = await set('ForB-1', 30, 1);
      const s2 = await set('ForC', 30, 2);
      const s3 = await set('ForB-2', 30, 3);
      const bigD = path.join(ROOT, 'sets', 'ForC-big.bin'); await makeBig(bigD, 40, 5);
      const stop = autoAccept([B, C]);
      const sent = await Promise.all([
        A.core.sendPaths(B.id, [s1]),
        A.core.sendPaths(C.id, [s2, bigD]),
        A.core.sendPaths(B.id, [s3]),
      ]);
      const res = await Promise.all(sent.map((t) => waitDone(A, t.id)));
      stop();
      ok(res.every((x) => x.status === 'done'), `one device sends 3 different sets to 2 devices at once (${res.map((x) => x.status).join(', ')})`);
      const d1 = await sameTree(s1, path.join(B.recv, 'ForB-1'));
      const d2 = await sameTree(s2, path.join(C.recv, 'ForC'));
      const d3 = await sameTree(s3, path.join(B.recv, 'ForB-2'));
      const bigOk = (await sha(path.join(C.recv, 'ForC-big.bin')).catch(() => '')) === (await sha(bigD));
      ok(!d1.length && !d2.length && !d3.length && bigOk, 'each device got exactly its own files, intact');
      ok(!fs.existsSync(path.join(C.recv, 'ForB-1')) && !fs.existsSync(path.join(B.recv, 'ForC')), 'nothing went to the wrong device');
    }

    // Two devices send a folder with the same name to a third at the same moment: kept apart, not mixed.
    {
      for (const d of all) await fsp.rm(d.recv, { recursive: true, force: true });
      const pa = path.join(ROOT, 'clash-a', 'Holiday'); await makeTree(pa, { 'a.txt': 'from A', 'shared.txt': 'A version' });
      const pb = path.join(ROOT, 'clash-b', 'Holiday'); await makeTree(pb, { 'b.txt': 'from B', 'shared.txt': 'B version' });
      const stop = autoAccept([C]);
      const [ta, tb] = await Promise.all([A.core.sendPaths(C.id, [pa]), B.core.sendPaths(C.id, [pb])]);
      const [ra, rb] = await Promise.all([waitDone(A, ta.id), waitDone(B, tb.id)]);
      stop();
      const folders = (await fsp.readdir(C.recv)).sort();
      const contents = folders.map((f) => fs.readFileSync(path.join(C.recv, f, 'shared.txt'), 'utf8')).sort();
      ok(ra.status === 'done' && rb.status === 'done' && JSON.stringify(folders) === '["Holiday","Holiday (1)"]'
        && JSON.stringify(contents) === '["A version","B version"]', `same-named folders arriving together stay separate (${folders.join(', ')})`);
    }

    // Cancel one of two simultaneous transfers; the other carries on.
    {
      const stop = autoAccept([A, B]);
      const [t1, t2] = await Promise.all([A.core.sendPaths(B.id, [big]), B.core.sendPaths(A.id, [big])]);
      await waitFor(() => A.state().transfers.find((t) => t.id === t1.id)?.bytesDone > 0, 3000, 5);
      await A.api('POST', `/api/transfers/${t1.id}/cancel`, {});
      const [r1, r2] = await Promise.all([waitDone(A, t1.id), waitDone(B, t2.id)]);
      stop();
      ok(r1.status === 'cancelled' && r2.status === 'done', `cancelling one transfer leaves the other running (${r1.status}, ${r2.status})`);
    }

    // ================================================================ hostile input and lock-down

    const offer = (list, dirs = []) => request(B.port, 'POST', '/peer/offer', { json: { proto: 1, from: { id: 'f'.repeat(32), name: 'Evil' }, items: list, dirs } });
    for (const p of ['../escape.txt', 'a/../../escape.txt', '..\\escape.txt', 'C:\\Windows\\evil.dll', 'C:/evil.txt']) {
      const res = await offer([{ path: p, size: 1 }]);
      ok(res.status === 400, `rejects path traversal: ${JSON.stringify(p)} -> HTTP ${res.status}`);
    }
    {
      const p = offer([{ path: 'CON.txt', size: 1 }, { path: 'what?.txt', size: 1 }, { path: 'trailing. ', size: 1 }, { path: '/abs/like.txt', size: 1 }]);
      const inc = await waitFor(() => B.state().transfers.find((t) => t.status === 'incoming'));
      ok(inc && JSON.stringify(inc.topNames) === JSON.stringify(['_CON.txt', 'what_.txt', 'trailing', 'abs']), `unsafe names are cleaned: ${JSON.stringify(inc && inc.topNames)}`);
      await B.api('POST', `/api/transfers/${inc.id}/decline`, {});
      await p;
    }
    let res = await request(B.port, 'PUT', '/peer/file?session=nope&i=0', { headers: { 'x-filehop-token': 'x', 'content-length': '1' }, body: 'x' });
    ok(res.status === 404, 'file upload without a valid session is refused');
    res = await offer([{ path: 'a.txt', size: -5 }]);
    ok(res.status === 400, 'negative sizes are rejected');
    res = await request(A.port, 'GET', '/api/state', { host: `127.0.0.1:${A.port}` });
    ok(res.status === 403, 'local API without the window token is refused');
    res = await request(A.port, 'GET', '/', { host: 'evil.example:48800' });
    ok(res.status === 403, 'window refuses foreign Host headers (DNS rebinding)');
    res = await request(A.port, 'GET', '/devices.js', { host: `127.0.0.1:${A.port}` });
    ok(res.status === 200 && String(res.data).includes('deviceArt'), 'the window can load the device pictures');
    const pics = await Promise.all(['laptop-silver', 'tower-graphite', 'desktop-silver'].map((n) => request(A.port, 'GET', `/devices/${n}.webp`, { host: `127.0.0.1:${A.port}` })));
    ok(pics.every((p) => p.status === 200), 'device images are served');
    const sneaky = await Promise.all(['/devices/..%2Fcore.js', '/devices/evil.webp', '/devices/laptop-silver.png'].map((p) => request(A.port, 'GET', p, { host: `127.0.0.1:${A.port}` })));
    ok(sneaky.every((p) => p.status === 404), 'only the known device images can be fetched');
    res = await request(A.port, 'GET', '/peer/hello');
    ok(res.status === 200 && res.data.app === 'filehop' && !('token' in res.data), 'peer hello exposes only public info');

    res = await A.api('POST', '/api/peers/add', { address: `127.0.0.1:${B.port}` });
    ok(res.status === 200 && res.data.id === B.id && res.data.manual, 'adding a device by IP works');
    res = await A.api('POST', '/api/peers/add', { address: '127.0.0.1:1' });
    ok(res.status === 502, 'an unreachable address gives a clear error');

    res = await A.api('POST', '/api/settings', { name: 'Renamed A' });
    const renamed = await waitFor(() => B.state().peers.find((p) => p.id === A.id)?.name === 'Renamed A', 6000, 100);
    ok(res.status === 200 && renamed, 'a rename shows up on the other devices');
    res = await A.api('POST', '/api/settings', { receiveDir: 'relative/path' });
    ok(res.status === 400, 'a relative receive folder is rejected');
    res = await A.api('POST', '/api/settings', { theme: 'dark' });
    const page = await request(A.port, 'GET', '/', { host: `127.0.0.1:${A.port}` });
    const saved = JSON.parse(fs.readFileSync(path.join(A.data, 'config.json'), 'utf8'));
    ok(res.status === 200 && res.data.theme === 'dark' && saved.theme === 'dark' && /<html lang="en" data-theme="dark">/.test(page.data),
      'the Dark theme is saved and the window opens in it');
    res = await A.api('POST', '/api/settings', { theme: 'purple' });
    ok(res.status === 400, 'an unknown theme is rejected');
  } finally {
    for (const d of all) await d.stop().catch(() => {});
    const errs = logs.filter((l) => /Unexpected error|TypeError|ReferenceError/.test(l));
    ok(errs.length === 0, `no unexpected errors in the logs${errs.length ? `:\n${errs.join('\n')}` : ''}`);
    await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {});
  }
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
