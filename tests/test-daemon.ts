/**
 * Session daemon: `orbis daemon start/stop/status/list`, `orbis open/snap/click/type/press/do`.
 *   npm run test:daemon
 *
 * Runs the real CLI in child processes against a local HTTP server. Daemon state goes to a temp
 * folder (ORBIS_DAEMON_DIR), so no running daemon of yours is touched.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-daemon-'));
process.env.ORBIS_DAEMON_DIR = dir;
const { request, liveState } = await import('../src/daemon/client.js');
const { readState, redactDaemonArgs } = await import('../src/daemon/state.js');

const cliPath = path.resolve('src/cli/index.ts');
// Async on purpose: the test's HTTP server must keep answering while the CLI runs
function orbis(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', cliPath, ...args], { env: { ...process.env, ORBIS_DAEMON_DIR: dir } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out, err }); });
  });
}

const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url?.startsWith('/next')) res.end('<html><head><title>Next</title></head><body><h1>Second page</h1></body></html>');
  else res.end('<html><head><title>Start</title></head><body><h1>Hello daemon</h1><input placeholder="Your name"><a href="/next">Go next</a></body></html>');
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

try {
  console.log('\nSession daemon');

  await test('open auto-starts the daemon and prints the page; state file is private', async () => {
    const r = (await orbis('open', `${base}/`, '--session', 'a'));
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /Hello daemon/);
    assert.match(r.err, /started daemon for session "a"/);
    const st = readState('a');
    assert.ok(st && st.pid > 0 && st.token.length === 48);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'a.json')).mode & 0o777, 0o600);
  });

  await test('page, refs and field values persist across commands', async () => {
    const snap = (await orbis('snap', '--session', 'a'));
    assert.equal(snap.code, 0, snap.err);
    assert.match(snap.out, /Hello daemon/);
    const input = snap.out.match(/(@\d+)[^\n]*Your name/);
    const link = snap.out.match(/(@\d+)[^\n]*Go next/);
    assert.ok(input && link, snap.out);
    assert.equal((await orbis('type', input[1], 'Ada Lovelace', '--session', 'a')).code, 0);
    const v = (await orbis('do', 'eval', '{"code":"document.querySelector(\'input\').value"}', '--session', 'a'));
    assert.equal(v.code, 0, v.err);
    assert.match(v.out, /Ada Lovelace/);
    const c = (await orbis('click', link[1], '--session', 'a'));
    assert.equal(c.code, 0, c.err);
    assert.match((await orbis('snap', '--session', 'a')).out, /Second page/);
  });

  await test('tool errors exit 1; bad JSON and bad session names are refused', async () => {
    const r = (await orbis('click', '@9999', '--session', 'a'));
    assert.equal(r.code, 1);
    assert.equal((await orbis('do', 'eval', '{not json', '--session', 'a')).code, 1);
    const bad = (await orbis('snap', '--session', '../x'));
    assert.equal(bad.code, 1);
    assert.match(bad.err + bad.out, /Invalid session name/);
  });

  await test('a wrong token is refused', async () => {
    const st = readState('a')!;
    const reply = await new Promise<string>((resolve) => {
      const s = net.connect(st.endpoint, () => s.write(JSON.stringify({ token: 'x'.repeat(48), method: 'status' }) + '\n'));
      s.on('data', (d) => resolve(String(d)));
    });
    assert.match(reply, /invalid session token/);
  });

  await test('sessions are separate browsers; status and list show them', async () => {
    assert.equal((await orbis('open', `${base}/next`, '--session', 'b')).code, 0);
    assert.match((await orbis('snap', '--session', 'b')).out, /Second page/);
    const st = (await orbis('daemon', 'status', '--session', 'b'));
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /Session "b": pid \d+/);
    const list = (await orbis('daemon', 'list')).out;
    assert.match(list, /^a\t/m);
    assert.match(list, /^b\t/m);
  });

  await test('firewall confirm: a non-interactive client declines; an approving client lets it run', async () => {
    const s = (await orbis('daemon', 'start', '--session', 'fw', '--firewall', 'standard'));
    assert.equal(s.code, 0, s.err);
    assert.match(s.out, /started for session "fw"/);
    assert.match((await orbis('daemon', 'start', '--session', 'fw')).out, /already running/);
    assert.equal((await orbis('open', `${base}/`, '--session', 'fw')).code, 0);
    const r = (await orbis('do', 'eval', '{"code":"6*7"}', '--session', 'fw'));
    assert.equal(r.code, 1);
    assert.match(r.err, /the AI agent wants to run JavaScript/);
    assert.match(r.err, /Not an interactive terminal/);
    assert.match(r.out, /the user declined it/);
    const asked: string[] = [];
    const ok = await request((await liveState('fw'))!, { method: 'call', tool: 'memora_eval', args: { code: '6*7' } }, { onConfirm: async (m) => { asked.push(m); return true; } });
    assert.equal(ok.type, 'result');
    assert.equal((ok as any).isError, false, (ok as any).text);
    assert.match((ok as any).text, /42/);
    assert.equal(asked.length, 1);
  });

  await test('two commands starting the same session at once start one daemon', async () => {
    const [x, y] = await Promise.all([orbis('open', `${base}/`, '--session', 'race'), orbis('open', `${base}/next`, '--session', 'race')]);
    assert.equal(x.code, 0, x.err);
    assert.equal(y.code, 0, y.err);
    const started = [x, y].filter((r) => /started daemon for session "race"/.test(r.err)).length;
    assert.equal(started, 1, x.err + y.err);
    assert.equal((await orbis('daemon', 'list')).out.split('\n').filter((l) => l.startsWith('race\t')).length, 1);
    assert.equal(fs.existsSync(path.join(dir, 'race.lock')), false, 'the start lock is released');
  });

  await test('daemon status and list mask secret flag values', async () => {
    assert.deepEqual(
      redactDaemonArgs(['--proxy-bearer-token', 'tok123', '--http-header', 'X-Api-Key: k123', '--http-proxy=http://u:pw@proxy:8080', '--otp-url', 'https://mail.test/otp?key=abc', '--engine', 'native']),
      ['--proxy-bearer-token', '***', '--http-header', 'X-Api-Key: ***', '--http-proxy=http://***:***@proxy:8080/', '--otp-url', 'https://mail.test/otp?***', '--engine', 'native'],
    );
    assert.equal((await orbis('daemon', 'start', '--session', 'sec', '--proxy-bearer-token', 'tok123', '--http-header', 'X-Api-Key: k123')).code, 0);
    const st = (await orbis('daemon', 'status', '--session', 'sec')).out + (await orbis('daemon', 'list')).out + fs.readFileSync(path.join(dir, 'sec.json'), 'utf8');
    assert.match(st, /--proxy-bearer-token \*\*\*/);
    assert.doesNotMatch(st, /tok123|k123/);
  });

  await test('stop removes the session; idle timeout stops a daemon by itself', async () => {
    assert.match((await orbis('daemon', 'stop', '--session', 'b')).out, /Stopped session "b"/);
    assert.equal((await orbis('daemon', 'status', '--session', 'b')).code, 1);
    assert.equal(readState('b'), null);
    assert.equal((await orbis('daemon', 'start', '--session', 'idle', '--idle-timeout', '1')).code, 0);
    await new Promise((r) => setTimeout(r, 4000));
    assert.equal(await liveState('idle'), null);
  });
} finally {
  (await orbis('daemon', 'stop', '--all'));
  server.close();
  // The daemons that just stopped may still hold their files (Windows)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\n${passed} passed\n`);
