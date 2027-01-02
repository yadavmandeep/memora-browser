// Runs Web Platform Tests (https://github.com/web-platform-tests/wpt), the tests browsers share, on the native engine.
//   node scripts/wpt.mjs                         all folders of the checkout in .wpt/
//   node scripts/wpt.mjs dom url/historical      only paths that start with these
//   node scripts/wpt.mjs --engine chrome         what Chrome answers on this server, for comparison (.wpt/results-chrome.json)
//   node scripts/wpt.mjs --failures dom          lists what fails there
// The checkout is not part of Orbis. It needs Python 3 for the server of the tests:
//   git clone --depth 1 --filter=blob:none --no-checkout https://github.com/web-platform-tests/wpt.git .wpt
//   git -C .wpt sparse-checkout set --no-cone --stdin < tests/wpt/folders.txt && git -C .wpt checkout
import { fork, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1]; };
const flag = name => { const i = args.indexOf(name); if (i >= 0) args.splice(i, 1); return i >= 0; };
const engine = option('--engine', 'native');
const processes = Number(option('--processes', engine === 'chrome' ? 3 : 4));
const tabs = Number(option('--tabs', engine === 'chrome' ? 2 : 12));
const workerFile = option('--worker', 'tests/wpt/worker.ts');
const name = option('--as', engine); // of the result files
const showFailures = flag('--failures');
const resume = flag('--resume');
const prefixes = args.map(a => a.replace(/^\/|\\/g, '/').replace(/^\//, ''));
const ROOT = '.wpt';
const PORT = 8100;
if (!fs.existsSync(`${ROOT}/resources/testharness.js`)) { console.error('No checkout in .wpt/. The first lines of scripts/wpt.mjs say how to get one.'); process.exit(2); }

// ---- The addresses to open
const FOLDERS = fs.readFileSync('tests/wpt/folders.txt', 'utf8').split(/\r?\n/).map(l => l.replace(/^\/|\/$/g, '')).filter(l => l && !/^(!|common|resources|interfaces|tools|wpt|LICENSE|config|docs|css\/support)/.test(l));
const tests = [];
function visit(dir) {
  for (const e of fs.readdirSync(`${ROOT}/${dir}`, { withFileTypes: true })) {
    const at = `${dir}/${e.name}`;
    if (e.isDirectory()) { if (!/^(resources?|support|tools|crashtests)$/.test(e.name)) visit(at); continue; }
    // Not standard yet, by hand, HTTP/2, or a script engine Orbis does not have
    if (at.startsWith('encoding/legacy-mb-')) continue; // tables of East Asian encodings, 100 MB of results
    if (/\.tentative|\/tentative\/|-manual|\.h2\.|\.serviceworker\.|\.sharedworker\./.test(at)) continue;
    const add = (url, source) => {
      const variants = [...source.matchAll(/(?:<meta\s+name=["']?variant["']?\s+content=|\/\/ META: variant=)["']?([^"'>\r\n]*)/g)].map(m => m[1].trim());
      for (const v of variants.length ? variants : ['']) tests.push(`/${url}${v}`);
    };
    if (/\.(any|window|worker)\.js$/.test(e.name)) {
      const source = fs.readFileSync(`${ROOT}/${at}`, 'utf8');
      const stem = at.replace(/\.js$/, '');
      if (!e.name.endsWith('.any.js')) { add(`${stem}.html`, source); continue; }
      const global = /\/\/ META: global=(.*)/.exec(source)?.[1] ?? 'window,dedicatedworker';
      if (/window/.test(global)) add(`${stem}.html`, source);
      if (/dedicatedworker|\bworker\b/.test(global) && !/!dedicatedworker/.test(global)) add(`${stem}.worker.html`, source);
    } else if (/\.(html?|xhtml|svg)$/.test(e.name)) {
      const source = fs.readFileSync(`${ROOT}/${at}`, 'utf8');
      if (/testharness\.js/.test(source)) add(at, source);
    }
  }
}
FOLDERS.filter(f => fs.existsSync(`${ROOT}/${f}`)).forEach(visit);
const chosen = prefixes.length ? tests.filter(t => prefixes.some(p => t.slice(1).startsWith(p))) : tests;

// ---- The server of the tests, on localhost only
fs.copyFileSync('tests/wpt/testharnessreport.js', `${ROOT}/resources/testharnessreport.js`);
fs.copyFileSync('tests/wpt/testdriver-vendor.js', `${ROOT}/resources/testdriver-vendor.js`);
fs.copyFileSync('tests/wpt/server.json', `${ROOT}/orbis-config.json`);
const up = () => fetch(`http://localhost:${PORT}/resources/testharness.js`).then(r => r.ok, () => false);
let server;
if (!await up()) {
  const log = fs.openSync(`${ROOT}/serve.log`, 'w');
  server = spawn('python', ['wpt', 'serve', '--config', 'orbis-config.json', '--no-h2'], { cwd: ROOT, stdio: ['ignore', log, log] });
  for (let i = 0; i < 60 && !await up(); i++) await new Promise(r => setTimeout(r, 500));
  if (!await up()) { console.error('The server did not start, see .wpt/serve.log'); stop(2); }
}
// It listens on 127.0.0.1 only. Windows tries ::1 first for "localhost" and takes two seconds to give up
for (const port of [8100, 8101, 8102]) {
  net.createServer((a) => {
    const b = net.connect(port, '127.0.0.1');
    a.pipe(b).pipe(a);
    a.on('error', () => b.destroy());
    b.on('error', () => a.destroy());
  }).on('error', () => { /* no IPv6, or served already */ }).listen(port, '::1');
}
function stop(code) {
  // It has a process per port
  if (server) { if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F']); else server.kill('SIGINT'); }
  process.exit(code);
}
process.on('SIGINT', () => stop(130));

// ---- Run
const results = new Map();
// Every result is written at once. --resume goes on with what is not in the file yet
const journal = `${ROOT}/results-${name}.jsonl`;
const file = `${ROOT}/results-${name}.json`;
if (resume && fs.existsSync(journal)) for (const l of fs.readFileSync(journal, 'utf8').split('\n')) { try { const r = JSON.parse(l); results.set(r.url, r); } catch { /* cut off */ } }
else fs.writeFileSync(journal, '');
const retried = new Set();
const queue = chosen.filter(t => !results.has(t));
const began = Date.now();
await Promise.all(Array.from({ length: processes }, () => new Promise((finish) => {
  const start = () => {
    const worker = fork(workerFile, [engine, String(tabs), `http://localhost:${PORT}`], { execArgv: ['--import', 'tsx', '--max-old-space-size=1500'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const mine = new Map();
    let last = Date.now();
    let served = 0;
    const feed = () => {
      // A new process now and then: whatever pages leave behind goes with it
      while (mine.size < tabs && queue.length && served < 400) { const t = queue.shift(); mine.set(t, false); served++; worker.send(t); }
      if (!mine.size) { clearInterval(watch); worker.removeAllListeners(); worker.kill(); if (queue.length) start(); else finish(); }
    };
    const ended = () => {
      clearInterval(watch);
      worker.removeAllListeners();
      worker.kill('SIGKILL');
      // One of them stopped the process. Each gets a second try alone in line, then counts as a crash
      for (const [t, begun] of mine) {
        if (begun && retried.has(t)) results.set(t, { url: t, status: 1, message: 'the process stopped', tests: [], ms: 0 });
        else { if (begun) retried.add(t); queue.push(t); }
      }
      start();
    };
    const watch = setInterval(() => { if (Date.now() - last > 30_000) ended(); }, 2000);
    worker.on('message', (m) => {
      last = Date.now();
      if (m.ready) feed();
      if (m.started) mine.set(m.started, true);
      if (m.result) { mine.delete(m.result.url); results.set(m.result.url, m.result); fs.appendFileSync(journal, JSON.stringify(m.result) + '\n'); if (results.size % 500 === 0) console.log(`${results.size} of ${chosen.length} (${((Date.now() - began) / 1000).toFixed(0)} s)`); feed(); }
    });
    worker.on('exit', ended);
  };
  start();
})));

// ---- Report. A subtest counts when Chrome passes it on this server: the rest needs things this setup does not have
const kept = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
for (const [url, r] of [...results].sort(([a], [b]) => (a < b ? -1 : 1))) kept[url] = r;
fs.writeFileSync(file, JSON.stringify(kept));
const chromeFile = `${ROOT}/results-chrome.json`;
const chrome = engine !== 'chrome' && fs.existsSync(chromeFile) ? JSON.parse(fs.readFileSync(chromeFile, 'utf8')) : null;
const rows = new Map();
const failures = [];
for (const url of chosen) {
  const r = results.get(url);
  const folder = FOLDERS.filter(f => url.startsWith(`/${f}/`))[0];
  const row = rows.get(folder) ?? { passed: 0, total: 0, files: 0, whole: 0 };
  rows.set(folder, row);
  const wanted = chrome ? (chrome[url]?.tests ?? []).filter(t => t[1] === 0).map(t => t[0]) : r.tests.map(t => t[0]);
  if (!wanted.length) continue;
  const got = new Map(r.tests.map(t => [t[0], t]));
  const bad = wanted.filter(name => got.get(name)?.[1] !== 0);
  row.files++;
  row.total += wanted.length;
  row.passed += wanted.length - bad.length;
  if (!bad.length) row.whole++;
  else failures.push({ url, harness: r.status ? `${r.status} ${r.message ?? ''}` : '', bad: bad.map(name => [name, got.get(name)?.[2] ?? 'not run']) });
}
const line = (title, r) => console.log(`${title.padEnd(36)} ${String(r.passed).padStart(7)} of ${String(r.total).padStart(7)}  ${(100 * r.passed / (r.total || 1)).toFixed(1).padStart(5)} %   files ${r.whole} of ${r.files}`);
console.log(`\nSubtests passed${chrome ? ', of those Chrome passes here' : ''}`);
const sum = { passed: 0, total: 0, files: 0, whole: 0 };
for (const [folder, r] of rows) { line(folder, r); for (const k in sum) sum[k] += r[k]; }
line('all', sum);
fs.writeFileSync(`${ROOT}/failures-${name}.json`, JSON.stringify(failures));
if (showFailures) for (const f of failures) { console.log(`\n${f.url} ${f.harness}`); for (const [n, m] of f.bad.slice(0, 15)) console.log(`   ${n.slice(0, 140)}\n      ${String(m).slice(0, 200)}`); }
console.log(`${chosen.length} addresses in ${((Date.now() - began) / 1000).toFixed(0)} s`);
stop(0);
