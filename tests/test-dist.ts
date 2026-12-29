// The built, minified bundle (run `npm run build` first): the other suites run the TypeScript sources and
// cannot see what the build breaks, e.g. page functions that call a helper of the bundle.
import assert from 'node:assert/strict';
import http from 'node:http';

const { ChromeEngine } = await import(new URL('../dist/index.js', import.meta.url).href);
const site = http.createServer((_req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<title>T</title><style>h1{color:red}</style><h1>Hi</h1><button>Go</button><script>localStorage.setItem("token","abc")</script>');
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const engine = new ChromeEngine({});
let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}
try {
  await engine.goto(`http://127.0.0.1:${(site.address() as any).port}/`);
  await test('session export keeps localStorage', async () => assert.match(JSON.stringify(await engine.dumpSession()), /abc/));
  await test('page storage can be read', async () => assert.match(JSON.stringify(await engine.storage('local', 'get', 'token')), /abc/));
  await test('screenshot with action boxes', async () => assert.ok(JSON.stringify(await engine.getVisionSnapshot({})).length > 500));
} finally {
  await engine.close();
  site.close();
}
console.log(`\n${passed} passed\n`);
process.exit(0);
