// Runs every test suite, several at a time, and shows the output of the ones that failed.
//   npm run test:all              (needs `npm run build` first, for test:dist)
//   npm run test:all -- --jobs 1
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

const { scripts } = JSON.parse(fs.readFileSync('package.json', 'utf8'));

// They measure time or memory: nothing else may run next to them
const ALONE = ['benchmark', 'test:script-speed', 'test:concurrency', 'test:settle'];
const SUITES = ['check:version', 'test:proxy', 'test:selenium', 'test:robots', 'test:scripts', 'test:page-loading', 'test:frameworks', 'test:cors', 'test:plain-get', 'test:page-apis',
  'test:ready', 'test:replay', 'test:resource-cache', 'test:platform', 'test:production', 'test:webdriver-frames', 'test:page-isolation',
  'test:agents', 'test:challenge', 'test:firewall', 'test:known-issues', 'test:documents', 'test:phase1', 'test:phase1-e2e', 'test:phase2',
  'test:phase3', 'test:open-issues', 'test:daemon', 'test:a2a', 'test:qa', 'test:declutter', 'test:review-fixes', 'test:screenshots',
  'test:uploads', 'test:failure-snapshot', 'test:cookie-ws', 'test:dist'];

const jobsAt = process.argv.indexOf('--jobs');
const jobs = jobsAt > 0 ? Math.max(1, Number(process.argv[jobsAt + 1]) || 1) : Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / 2)));

// An npm script as its single commands: `npm run a && tsx b` -> [...a, 'tsx b']
function commandsOf(name) {
  if (!scripts[name]) throw new Error(`package.json has no script "${name}"`);
  return scripts[name].split('&&').map(c => c.trim()).flatMap(c => (c.startsWith('npm run ') ? commandsOf(c.slice(8)) : [c]));
}

const failed = [];
function run(command) {
  const [tool, ...args] = command.split(/\s+/);
  const file = tool === 'tsx' ? ['node_modules/tsx/dist/cli.mjs'] : [];
  const started = Date.now();
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [...file, ...args], { env: process.env });
    let output = '';
    p.stdout.on('data', d => { output += d; });
    p.stderr.on('data', d => { output += d; });
    const limit = setTimeout(() => { output += '\nstopped after 10 minutes'; p.kill('SIGKILL'); }, 600_000);
    p.on('close', (code) => {
      clearTimeout(limit);
      console.log(`${code === 0 ? 'ok    ' : 'FAILED'} ${command} (${((Date.now() - started) / 1000).toFixed(0)} s)`);
      if (code !== 0) failed.push({ command, output });
      resolve();
    });
  });
}

const started = Date.now();
for (const command of ALONE.flatMap(commandsOf)) await run(command);
const queue = [...new Set(SUITES.flatMap(commandsOf))];
await Promise.all(Array.from({ length: jobs }, async () => { while (queue.length) await run(queue.shift()); }));

for (const { command, output } of failed) {
  const tail = output.trimEnd().split('\n').slice(-60).join('\n');
  console.log(`\n──── ${command}\n${tail}`);
  // On the summary page of the GitHub run, so that nobody has to search the log
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=${command}::${tail.slice(-3000).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
}
console.log(`\n${failed.length ? `${failed.length} FAILED` : 'All suites passed'} in ${((Date.now() - started) / 1000).toFixed(0)} s (${jobs} at a time)`);
process.exit(failed.length ? 1 : 0);
