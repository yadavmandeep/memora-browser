import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { NetworkFetcher } from '../src/network/fetcher.js';

// Navigations and plain files are read without fetch() (src/network/plain-get.ts). What arrives has to be what fetch() gives

let passed = 0;
async function test(name: string, fn: () => Promise<void>): Promise<void> { await fn(); passed++; console.log(`  ✓ ${name}`); }
const PAGE = `<!doctype html><title>T</title><p>${'grüße '.repeat(2000)}</p>`;
const ENCODERS: Record<string, (b: Buffer) => Buffer> = { gzip: zlib.gzipSync, 'x-gzip': zlib.gzipSync, deflate: zlib.deflateSync, br: zlib.brotliCompressSync };

const server = http.createServer((req, res) => {
  const url = new URL(req.url!, 'http://x');
  const type = { 'content-type': 'text/html; charset=utf-8' };
  const coding = url.searchParams.get('as');
  if (url.pathname === '/page') {
    let body: Buffer = Buffer.from(PAGE);
    for (const c of (coding ?? '').split(',').filter(c => ENCODERS[c])) body = ENCODERS[c](body);
    res.writeHead(200, { ...type, ...(coding ? { 'content-encoding': coding } : {}) }).end(body);
  } else if (url.pathname === '/cut') res.writeHead(200, { ...type, 'content-encoding': 'gzip' }).end(zlib.gzipSync(PAGE, { level: 0 }).subarray(0, 5000));
  else if (url.pathname === '/bad') res.writeHead(200, { ...type, 'content-encoding': 'gzip' }).end('this is not gzip');
  else if (url.pathname === '/bomb') res.writeHead(200, { ...type, 'content-encoding': 'gzip' }).end(zlib.gzipSync(Buffer.alloc(5 * 1024 * 1024, 97)));
  else if (url.pathname === '/large') { res.writeHead(200, type); for (let i = 0; i < 40; i++) res.write(Buffer.alloc(64 * 1024, 97)); res.end(); }
  else if (url.pathname === '/declared') { res.writeHead(200, { ...type, 'content-length': String(9 * 1024 * 1024) }); res.write('a'); }
  else if (url.pathname === '/slow') { res.writeHead(200, type); res.write('<p>first'); }
  else if (url.pathname === '/never') { /* no answer */ }
  else if (url.pathname === '/hints') { res.writeEarlyHints({ link: '</a.css>; rel=preload' }); res.writeHead(200, type).end('<p>after hints'); }
  else if (url.pathname === '/many') res.writeHead(200, [['content-type', 'text/html'], ['x-a', '1'], ['X-A', '2'], ['set-cookie', 'a=1'], ['set-cookie', 'b=2']] as any).end('ok');
  else if (url.pathname === '/to') res.writeHead(302, { location: '/page', 'set-cookie': 'hop=1' }).end('moved');
  else if (url.pathname === '/echo') res.writeHead(200, type).end(JSON.stringify({ url: req.url, headers: req.rawHeaders }));
  else res.writeHead(404, type).end('none');
}).listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const fetcher = new NetworkFetcher({ maxResponseMb: 2 });

console.log('Plain GET');
for (const as of ['', 'gzip', 'x-gzip', 'deflate', 'br', 'deflate,gzip']) await test(`content-encoding: ${as || 'none'}`, async () => {
  assert.equal((await fetcher.request(`${at}/page?as=${as}`)).body, PAGE);
});
await test('a packed answer that ends too early: the part that came is used', async () => {
  const { body } = await fetcher.request(`${at}/cut`);
  assert.ok(body.length > 1000 && PAGE.startsWith(body.slice(0, 1000)));
});
await test('an encoding nobody knows: the bytes as they came', async () => assert.equal((await fetcher.request(`${at}/page?as=rot13`)).body, PAGE));
await test('broken data is an error', async () => { await assert.rejects(fetcher.request(`${at}/bad`), /failed: incorrect header check/); });
await test('the size limit: unpacked, streamed and declared', async () => {
  for (const path of ['bomb', 'large', 'declared']) await assert.rejects(fetcher.request(`${at}/${path}`), /larger than 2 MB/);
});
await test('the time limit: before the answer and within it', async () => {
  for (const path of ['never', 'slow']) await assert.rejects(fetcher.request(`${at}/${path}`, { timeoutMs: 200 }), /Navigation timeout after 200ms/);
});
await test('103 Early Hints are passed over', async () => assert.equal((await fetcher.request(`${at}/hints`)).body, '<p>after hints'));
await test('headers that come more than once', async () => {
  const r = await fetcher.request(`${at}/many`);
  assert.equal(r.headers['x-a'], '1, 2');
  assert.match((await fetcher.request(`${at}/echo`)).body, /a=1; b=2/);
});
await test('a redirect keeps its cookie', async () => {
  const r = await fetcher.request(`${at}/to`);
  assert.equal(r.url, `${at}/page`);
  assert.match((await fetcher.request(`${at}/echo`)).body, /hop=1/);
});
await test('an empty query stays in the address', async () => assert.equal(JSON.parse((await fetcher.request(`${at}/echo?`)).body).url, '/echo?'));
await test('a server that hangs up, and one that is not there', async () => {
  const gone = net.createServer(c => { c.on('error', () => {}); c.once('data', () => c.destroy()); }).listen(0, '127.0.0.1');
  await new Promise(r => gone.once('listening', r));
  const address = `http://127.0.0.1:${(gone.address() as AddressInfo).port}/`;
  await assert.rejects(fetcher.request(address), /Request to http.* failed: /);
  await new Promise(r => gone.close(r));
  await assert.rejects(fetcher.request(address), /failed: .*ECONNREFUSED/);
});
await test('ports that browsers refuse', async () => { await assert.rejects(fetcher.request('http://127.0.0.1:6000/'), /bad port/); });

await fetcher.close();
server.closeAllConnections();
server.close();
console.log(`${passed} passed`);
process.exit(0);
