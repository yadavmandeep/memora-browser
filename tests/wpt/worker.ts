// Runs Web Platform Tests in one engine, several pages at a time. Started by scripts/wpt.mjs, which sends the addresses
import type { MemoraPage } from '../../src/engine/page.js';

export interface Result { url: string; status: number; message?: string; tests: [name: string, status: number, message: string | null][]; ms: number }
interface Tab {
  open(url: string): Promise<void>;
  read(): Promise<string>;
  timeUp(): Promise<void>; isLong(): Promise<boolean>;
  drive(): Promise<void>;
  close(): Promise<void>;
}

const [, , engine, tabs, base] = process.argv;
// Most tests take milliseconds. One that waits longer than this waits for something that will not come
const LIMIT_MS = 10000;
const LONG_MS = 40000;
const LONG = `String(!!document.querySelector('meta[name=timeout][content=long]'))`;
const READ = 'window.__wptDone || ""';
const COMMANDS = 'JSON.stringify((window.__wptCommands || []).splice(0))';
const settle = (id: number, error: string | null, value: unknown = null) => `window.__wptSettle(${id}, ${JSON.stringify(error)}, ${JSON.stringify(value)})`;
interface Command { id: number; what: 'click' | 'keys' | 'cookies'; keys?: string }

// WebDriver's codes of keys that type nothing
const KEYS: Record<string, string> = {
  '\uE003': 'Backspace', '\uE004': 'Tab', '\uE006': 'Enter', '\uE007': 'Enter', '\uE00C': 'Escape', '\uE00D': ' ', '\uE00E': 'PageUp', '\uE00F': 'PageDown', '\uE010': 'End',
  '\uE011': 'Home', '\uE012': 'ArrowLeft', '\uE013': 'ArrowUp', '\uE014': 'ArrowRight', '\uE015': 'ArrowDown', '\uE017': 'Delete',
};

async function native(): Promise<() => Promise<Tab>> {
  const { MemoraBrowser } = await import('../../src/engine/browser.js');
  const { performAction } = await import('../../src/engine/native-actions.js');
  const browser = new MemoraBrowser({ stealth: true, network: { allowPrivate: true } as any });
  return async () => {
    const page = browser.newPage({ isolated: true }) as unknown as MemoraPage;
    page.autoNavigate = true;
    const find = page.resolveElement.bind(page);
    page.resolveElement = (t: any) => (typeof t === 'string' ? find(t) : t);
    const raw = (code: string) => { try { return page.sandbox.evaluateRaw(code, 5000); } catch { return ''; } };
    return {
      open: async url => { await page.goto(url, { settleTimeoutMs: 0, timeoutMs: LIMIT_MS }); },
      read: async () => String(raw(READ) ?? ''),
      timeUp: async () => { raw('typeof timeout === "function" && timeout()'); },
      isLong: async () => raw(LONG) === 'true',
      drive: async () => {
        for (const c of JSON.parse(String(raw(COMMANDS) || '[]')) as Command[]) {
          try {
            const el = raw(`window.__wptElements[${c.id}]`);
            if (c.what === 'click') await performAction(page, el, 'click', undefined, {});
            if (c.what === 'keys') for (const ch of c.keys!) await performAction(page, el, KEYS[ch] ? 'press' : 'type', KEYS[ch] ?? ch, {});
            if (c.what === 'cookies') (page as any).fetcher.cookieJar.clear();
            raw(settle(c.id, null));
          } catch (e: any) { raw(settle(c.id, String(e?.message ?? e))); }
        }
      },
      close: async () => { const { context } = page as any; page.close(); if (context) browser.closeContext(context.id); },
    };
  };
}

async function chrome(): Promise<() => Promise<Tab>> {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  // A profile takes longer to make than most tests take: each is used for 25 of them
  const spare: { context: import('playwright-core').BrowserContext; used: number }[] = [];
  return async () => {
    const profile = spare.pop() ?? { context: await browser.newContext(), used: 0 };
    const { context } = profile;
    const page = await context.newPage();
    page.on('dialog', d => { d.accept().catch(() => {}); });
    const raw = (code: string) => page.evaluate(code).catch(() => '');
    return {
      open: async url => { await page.goto(url, { waitUntil: 'commit', timeout: LIMIT_MS }); },
      read: async () => String(await raw(READ) ?? ''),
      timeUp: async () => { await raw('typeof timeout === "function" && timeout()'); },
      isLong: async () => await raw(LONG) === 'true',
      drive: async () => {
        for (const c of JSON.parse(String(await raw(COMMANDS) || '[]')) as Command[]) {
          try {
            const el = (await page.evaluateHandle(`window.__wptElements[${c.id}]`)).asElement();
            if (c.what === 'click') await el!.click({ timeout: 2000 });
            if (c.what === 'keys') { await el!.focus(); for (const ch of c.keys!) await (KEYS[ch] ? page.keyboard.press(KEYS[ch]) : page.keyboard.type(ch)); }
            if (c.what === 'cookies') await context.clearCookies();
            await raw(settle(c.id, null));
          } catch (e: any) { await raw(settle(c.id, String(e?.message ?? e))); }
        }
      },
      close: async () => {
        if (++profile.used >= 25) return context.close();
        await raw('try { localStorage.clear(); sessionStorage.clear(); } catch {}');
        await context.clearCookies();
        for (const p of context.pages()) await p.close();
        spare.push(profile);
      },
    };
  };
}

const newTab = await (engine === 'chrome' ? chrome() : native());
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function run(path: string): Promise<Result> {
  const started = Date.now();
  let tab: Tab | undefined;
  try {
    tab = await newTab();
    const opened = tab.open(base + path);
    opened.catch(() => {});
    let done = '';
    let late = false;
    // Tests that say they are long get more time, as in the runner of the project
    let limit = LIMIT_MS;
    for (;;) {
      done = await tab.read();
      if (done) break;
      const ms = Date.now() - started;
      if (ms > limit + 2000) break;
      if (ms > limit && limit === LIMIT_MS && await tab.isLong()) limit = LONG_MS;
      if (ms > limit && !late) { late = true; await tab.timeUp(); }
      await tab.drive();
      await sleep(ms < 300 ? 5 : 30);
    }
    if (!done) return { url: path, status: 2, message: 'no result', tests: [], ms: Date.now() - started };
    return { url: path, ...JSON.parse(done), ms: Date.now() - started };
  } catch (e: any) {
    return { url: path, status: 1, message: String(e?.message ?? e), tests: [], ms: Date.now() - started };
  } finally { await tab?.close().catch(() => {}); }
}

process.on('unhandledRejection', () => {});
process.on('uncaughtException', () => {});
const waiting: string[] = [];
let wake: (() => void) | null = null;
process.on('message', (m: string) => { waiting.push(m); wake?.(); });
for (let i = 0; i < Number(tabs); i++) {
  void (async () => {
    for (;;) {
      const next = waiting.shift();
      if (!next) { await new Promise<void>(r => { const before = wake; wake = () => { before?.(); r(); }; }); continue; }
      process.send!({ started: next });
      process.send!({ result: await run(next) });
    }
  })();
}
process.send!({ ready: true });
